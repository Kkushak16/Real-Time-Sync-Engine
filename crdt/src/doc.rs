//! The document: an op log of changes, causal import, version vectors and (shallow) snapshots.

use std::collections::{BTreeMap, HashMap};

use crate::enc::{DecodeError, Reader, Writer, R};
use crate::seq::{Content, Item, Seq};
use crate::Id;

/// peer -> number of that peer's ops seen (the next counter expected).
pub type VV = BTreeMap<u64, u32>;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Kind {
    Text = 0,
    List = 1,
    Map = 2,
}

impl Kind {
    fn from(b: u8) -> R<Kind> {
        match b {
            0 => Ok(Kind::Text),
            1 => Ok(Kind::List),
            2 => Ok(Kind::Map),
            _ => Err(DecodeError),
        }
    }
}

#[derive(Clone, Debug)]
pub enum OpBody {
    /// Insert a run; it takes one counter per unit.
    Insert { left: Option<Id>, right: Option<Id>, content: Content },
    /// Delete spans of units; takes one counter.
    Delete { spans: Vec<(Id, u32)> },
    /// Set (Some) or remove (None) a key; takes one counter. Value is JSON text.
    Set { key: String, value: Option<String> },
}

#[derive(Clone, Debug)]
pub struct Op {
    pub kind: Kind,
    pub name: String,
    pub body: OpBody,
}

impl Op {
    pub fn len(&self) -> u32 {
        match &self.body {
            OpBody::Insert { content, .. } => content.len(),
            _ => 1,
        }
    }
}

#[derive(Clone, Debug)]
pub struct Change {
    pub peer: u64,
    pub ctr: u32,
    pub lamport: u32,
    pub deps: Vec<Id>,
    pub ops: Vec<Op>,
}

impl Change {
    pub fn len(&self) -> u32 {
        self.ops.iter().map(|o| o.len()).sum()
    }
    fn last(&self) -> Id {
        Id { peer: self.peer, ctr: self.ctr + self.len() - 1 }
    }
    /// The part of this change from counter `from` on (an insert run is cut mid-way if needed).
    fn slice_from(&self, from: u32) -> Change {
        if from <= self.ctr {
            return self.clone();
        }
        let mut ctr = self.ctr;
        let mut ops = Vec::new();
        for op in &self.ops {
            let n = op.len();
            if ctr + n <= from {
                ctr += n;
                continue;
            }
            if ctr < from {
                if let OpBody::Insert { content, right, .. } = &op.body {
                    let off = from - ctr;
                    ops.push(Op {
                        kind: op.kind,
                        name: op.name.clone(),
                        body: OpBody::Insert {
                            left: Some(Id { peer: self.peer, ctr: from - 1 }),
                            right: *right,
                            content: content.slice(off),
                        },
                    });
                }
            } else {
                ops.push(op.clone());
            }
            ctr += n;
        }
        Change {
            peer: self.peer,
            ctr: from,
            lamport: self.lamport + (from - self.ctr),
            deps: vec![Id { peer: self.peer, ctr: from - 1 }],
            ops,
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct MapState {
    pub entries: BTreeMap<String, (u32, u64, Option<String>)>, // key -> (lamport, peer, value)
}

#[derive(Clone, Debug, Default)]
pub struct Doc {
    pub peer: u64,
    pub next_lamport: u32,
    pub vv: VV,
    pub frontiers: Vec<Id>,
    pub changes: BTreeMap<u64, Vec<Change>>, // per peer, ascending counter
    pub seqs: BTreeMap<(Kind, String), Seq>,
    pub maps: BTreeMap<String, MapState>,
    pending: Vec<Change>,  // received but not yet causally ready
    staged: Vec<Op>,       // local ops since the last commit
    /// Shallow docs: history before this version was dropped (empty when the full history is here).
    pub root: VV,
    base_bytes: Vec<u8>, // encoded state at `root`, kept so later snapshots can carry it
}

pub fn covers(v: &VV, id: Id) -> bool {
    v.get(&id.peer).copied().unwrap_or(0) > id.ctr
}

impl Doc {
    pub fn new(peer: u64) -> Doc {
        Doc { peer, ..Default::default() }
    }

    // ---- local edits -------------------------------------------------------------------

    fn next_ctr(&self) -> u32 {
        self.vv.get(&self.peer).copied().unwrap_or(0) + self.staged.iter().map(|o| o.len()).sum::<u32>()
    }

    /// Apply a local op to the state now and stage it for the next commit.
    fn local(&mut self, op: Op) {
        let id = Id { peer: self.peer, ctr: self.next_ctr() };
        let lamport = self.next_lamport + self.staged.iter().map(|o| o.len()).sum::<u32>();
        self.apply_op(&op, id, lamport);
        self.staged.push(op);
    }

    pub fn seq_insert(&mut self, kind: Kind, name: &str, pos: u32, content: Content) {
        if content.len() == 0 {
            return;
        }
        let seq = self.seqs.entry((kind, name.to_string())).or_default();
        let pos = pos.min(seq.visible_len());
        let (left, right) = seq.origins_at(pos);
        self.local(Op { kind, name: name.to_string(), body: OpBody::Insert { left, right, content } });
    }

    pub fn seq_delete(&mut self, kind: Kind, name: &str, pos: u32, len: u32) {
        let Some(seq) = self.seqs.get(&(kind, name.to_string())) else { return };
        let spans = seq.spans(pos, len);
        if spans.is_empty() {
            return;
        }
        self.local(Op { kind, name: name.to_string(), body: OpBody::Delete { spans } });
    }

    pub fn map_set(&mut self, name: &str, key: &str, value: Option<String>) {
        self.local(Op { kind: Kind::Map, name: name.to_string(), body: OpBody::Set { key: key.to_string(), value } });
    }

    /// Seal staged ops into a change. Returns its encoded update, or None if nothing was staged.
    pub fn commit(&mut self) -> Option<Vec<u8>> {
        if self.staged.is_empty() {
            return None;
        }
        let ops = std::mem::take(&mut self.staged);
        let ch = Change {
            peer: self.peer,
            ctr: self.vv.get(&self.peer).copied().unwrap_or(0),
            lamport: self.next_lamport,
            deps: self.frontiers.clone(),
            ops,
        };
        self.record(ch.clone());
        Some(encode_update(&[ch]))
    }

    // ---- applying ops ------------------------------------------------------------------

    fn apply_op(&mut self, op: &Op, id: Id, lamport: u32) {
        match &op.body {
            OpBody::Insert { left, right, content } => {
                let seq = self.seqs.entry((op.kind, op.name.clone())).or_default();
                let item = Item { id, left: *left, right: *right, len: content.len(), content: content.clone(), deleted: false };
                let _ = seq.integrate(item); // origins exist under causal delivery
            }
            OpBody::Delete { spans } => {
                let seq = self.seqs.entry((op.kind, op.name.clone())).or_default();
                for &(start, len) in spans {
                    seq.delete(start, len);
                }
            }
            OpBody::Set { key, value } => {
                let m = self.maps.entry(op.name.clone()).or_default();
                let wins = match m.entries.get(key) {
                    Some(&(l, p, _)) => (lamport, id.peer) > (l, p),
                    None => true,
                };
                if wins {
                    m.entries.insert(key.clone(), (lamport, id.peer, value.clone()));
                }
            }
        }
    }

    /// Book-keeping once a change's ops are in the state: log, version, frontiers, clock.
    fn record(&mut self, ch: Change) {
        let len = ch.len();
        self.vv.insert(ch.peer, ch.ctr + len);
        self.frontiers.retain(|f| !ch.deps.contains(f) && !(f.peer == ch.peer && f.ctr < ch.ctr + len));
        self.frontiers.push(ch.last());
        self.frontiers.sort();
        self.next_lamport = self.next_lamport.max(ch.lamport + len);
        self.changes.entry(ch.peer).or_default().push(ch);
    }

    fn ready(&self, ch: &Change) -> bool {
        self.vv.get(&ch.peer).copied().unwrap_or(0) >= ch.ctr && ch.deps.iter().all(|&d| covers(&self.vv, d))
    }

    /// Import an update or a snapshot. Idempotent; changes whose dependencies are missing wait.
    pub fn import(&mut self, bytes: &[u8]) -> R<()> {
        let blob = decode_blob(bytes)?;
        if let Some(base) = blob.base {
            if self.vv.is_empty() && self.pending.is_empty() {
                self.load_base(base);
            } else if !blob.root.iter().all(|(&p, &n)| self.vv.get(&p).copied().unwrap_or(0) >= n) {
                // We lack part of the root (say, edits made offline before a first sync): rebuild on the
                // base and replay what we have beyond it. The base keeps every item and origin, so this
                // places them unless our own root is newer, or a change depends on history that is gone.
                if !self.root.iter().all(|(&p, &n)| blob.root.get(&p).copied().unwrap_or(0) >= n) {
                    return Err(DecodeError);
                }
                let mut d = Doc::new(self.peer);
                d.load_base(base);
                d.next_lamport = d.next_lamport.max(self.next_lamport);
                d.pending = self.changes_since(&blob.root);
                d.pending.extend(self.pending.iter().cloned());
                d.pending.extend(blob.changes);
                d.drain();
                if !self.vv.iter().all(|(&p, &n)| d.vv.get(&p).copied().unwrap_or(0) >= n) {
                    return Err(DecodeError); // all or nothing: never drop an op we have (its counter would be reused)
                }
                d.staged = std::mem::take(&mut self.staged);
                *self = d;
                return Ok(());
            }
        }
        self.pending.extend(blob.changes);
        self.drain();
        Ok(())
    }

    /// Apply every pending change whose dependencies are met. Lamport order respects causality,
    /// so one pass usually applies everything; later passes pick up changes that arrived early.
    fn drain(&mut self) {
        self.pending.sort_by_key(|c| (c.lamport, c.peer, c.ctr));
        loop {
            let before = self.pending.len();
            for ch in std::mem::take(&mut self.pending) {
                let seen = self.vv.get(&ch.peer).copied().unwrap_or(0);
                if ch.ctr + ch.len() <= seen {
                    continue; // already have it
                }
                if !self.ready(&ch) {
                    self.pending.push(ch);
                    continue;
                }
                let ch = ch.slice_from(seen);
                let mut ctr = ch.ctr;
                for op in &ch.ops {
                    self.apply_op(op, Id { peer: ch.peer, ctr }, ch.lamport + (ctr - ch.ctr));
                    ctr += op.len();
                }
                self.record(ch);
            }
            if self.pending.len() == before || self.pending.is_empty() {
                return;
            }
        }
    }

    // ---- versions ----------------------------------------------------------------------

    /// Version vector of the causal history of `ids`, as far as this doc's log reaches.
    pub fn vv_of(&self, ids: &[Id]) -> VV {
        let mut vv = self.root.clone();
        let mut work: Vec<Id> = ids.to_vec();
        while let Some(id) = work.pop() {
            let have = vv.get(&id.peer).copied().unwrap_or(0);
            if have > id.ctr {
                continue;
            }
            vv.insert(id.peer, id.ctr + 1);
            for ch in self.changes.get(&id.peer).into_iter().flatten() {
                if ch.ctr <= id.ctr && ch.ctr + ch.len() > have {
                    work.extend(ch.deps.iter().copied());
                }
            }
        }
        vv
    }

    // ---- export ------------------------------------------------------------------------

    fn changes_since(&self, from: &VV) -> Vec<Change> {
        let mut out: Vec<Change> = Vec::new();
        for (peer, list) in &self.changes {
            let seen = from.get(peer).copied().unwrap_or(0);
            for ch in list {
                if ch.ctr + ch.len() > seen {
                    out.push(ch.slice_from(seen));
                }
            }
        }
        out.sort_by_key(|c| c.lamport);
        out
    }

    /// Updates the holder of `from` lacks. Err if `from` is older than this shallow doc's root.
    pub fn export_since(&self, from: &VV) -> Result<Vec<u8>, ()> {
        if !self.root.iter().all(|(&p, &n)| from.get(&p).copied().unwrap_or(0) >= n) {
            return Err(());
        }
        Ok(encode_update(&self.changes_since(from)))
    }

    /// Full state: the shallow base (if any) plus every change after it.
    pub fn snapshot(&self) -> Vec<u8> {
        let base = if self.root.is_empty() { None } else { Some(self.base_at_root()) };
        encode_blob(base.as_deref(), &self.root, &self.changes_since(&self.root))
    }

    /// State at `root`, with every change after it; history before `root` is dropped.
    pub fn shallow_snapshot(&self, root: &VV) -> Option<Vec<u8>> {
        if root.values().all(|&n| n == 0) || !root.iter().all(|(&p, &n)| self.vv.get(&p).copied().unwrap_or(0) >= n) {
            return None;
        }
        // Rebuild the state at `root` from this doc's base and its changes up to `root`.
        let mut at = Doc::new(self.peer);
        if !self.root.is_empty() {
            if !self.root.iter().all(|(&p, &n)| root.get(&p).copied().unwrap_or(0) >= n) {
                return None; // root is older than what we kept
            }
            at.load_base(decode_base(&self.base_at_root()).ok()?);
        }
        let mut upto: Vec<Change> = Vec::new();
        for list in self.changes.values() {
            for ch in list {
                let lim = root.get(&ch.peer).copied().unwrap_or(0);
                if ch.ctr < lim {
                    upto.push(truncate(ch, lim));
                }
            }
        }
        at.pending = upto;
        at.drain();
        let want: VV = root.iter().filter(|(_, &n)| n > 0).map(|(&p, &n)| (p, n)).collect();
        if !at.pending.is_empty() || at.vv != want {
            return None; // root is not a causally closed version of this doc
        }
        let base = at.encode_base();
        Some(encode_blob(Some(&base), &at.vv, &self.changes_since(&at.vv)))
    }

    // ---- base state (the materialised state at a shallow root) ------------------------

    fn base_at_root(&self) -> Vec<u8> {
        self.base_bytes.clone() // the state at `root` can't be rebuilt after later edits, so it is kept from load
    }

    fn encode_base(&self) -> Vec<u8> {
        encode_base(self.next_lamport, &self.frontiers, &self.seqs, &self.maps)
    }

    fn load_base(&mut self, b: Base) {
        self.next_lamport = b.next_lamport;
        self.frontiers = b.frontiers;
        self.seqs = b.seqs;
        self.maps = b.maps;
        self.vv = b.root.clone();
        self.root = b.root;
        self.base_bytes = b.bytes;
    }
}

/// `ch` cut to counters below `lim`.
fn truncate(ch: &Change, lim: u32) -> Change {
    if ch.ctr + ch.len() <= lim {
        return ch.clone();
    }
    let mut out = Change { peer: ch.peer, ctr: ch.ctr, lamport: ch.lamport, deps: ch.deps.clone(), ops: Vec::new() };
    let mut ctr = ch.ctr;
    for op in &ch.ops {
        if ctr >= lim {
            break;
        }
        let n = op.len();
        if ctr + n <= lim {
            out.ops.push(op.clone());
        } else if let OpBody::Insert { left, right, content } = &op.body {
            let keep = lim - ctr;
            let mut c = content.clone();
            let _ = match &mut c {
                Content::Text(t) => {
                    t.truncate(keep as usize);
                }
                Content::Values(v) => {
                    v.truncate(keep as usize);
                }
            };
            out.ops.push(Op { kind: op.kind, name: op.name.clone(), body: OpBody::Insert { left: *left, right: *right, content: c } });
        }
        ctr += n;
    }
    out
}

// ---- wire format ----------------------------------------------------------------------
// blob = "rc2" | kind (0 update, 1 snapshot) | [root vv | base bytes] | tables | changes
// Ids are (peer index, counter) into the blob's peer table, containers index its name table.
// On export, a chain of same-peer changes (each depending only on the previous one) becomes one
// change, and an insert that continues the previous run joins it.

const MAGIC: &[u8] = b"rc2";

pub struct Blob {
    pub root: VV,
    pub base: Option<Base>,
    pub changes: Vec<Change>,
}

pub struct Base {
    next_lamport: u32,
    frontiers: Vec<Id>,
    seqs: BTreeMap<(Kind, String), Seq>,
    maps: BTreeMap<String, MapState>,
    root: VV,
    bytes: Vec<u8>,
}

#[derive(Default)]
struct Tables {
    peers: Vec<u64>,
    pidx: HashMap<u64, u64>,
    names: Vec<(Kind, String)>,
    nidx: HashMap<(Kind, String), u64>,
}

impl Tables {
    fn peer(&mut self, p: u64) -> u64 {
        if let Some(&i) = self.pidx.get(&p) {
            return i;
        }
        self.peers.push(p);
        let i = (self.peers.len() - 1) as u64;
        self.pidx.insert(p, i);
        i
    }
    fn name(&mut self, k: Kind, n: &str) -> u64 {
        let key = (k, n.to_string());
        if let Some(&i) = self.nidx.get(&key) {
            return i;
        }
        self.names.push(key.clone());
        let i = (self.names.len() - 1) as u64;
        self.nidx.insert(key, i);
        i
    }
    fn id(&mut self, w: &mut Writer, id: Id) {
        let p = self.peer(id.peer);
        w.u64(p);
        w.u32(id.ctr);
    }
    fn opt_id(&mut self, w: &mut Writer, id: Option<Id>) {
        match id {
            Some(id) => {
                w.0.push(1);
                self.id(w, id);
            }
            None => w.0.push(0),
        }
    }
    /// The tables, then the body that was written against them.
    fn finish(self, out: &mut Writer, body: Writer) {
        out.u64(self.peers.len() as u64);
        for p in &self.peers {
            out.u64(*p);
        }
        out.u64(self.names.len() as u64);
        for (k, n) in &self.names {
            out.0.push(*k as u8);
            out.str(n);
        }
        out.0.extend_from_slice(&body.0);
    }
}

struct ReadTables {
    peers: Vec<u64>,
    names: Vec<(Kind, String)>,
}

impl ReadTables {
    fn read(r: &mut Reader) -> R<ReadTables> {
        let np = r.u64()?;
        let mut peers = Vec::new();
        for _ in 0..np {
            peers.push(r.u64()?);
        }
        let nn = r.u64()?;
        let mut names = Vec::new();
        for _ in 0..nn {
            names.push((Kind::from(r.u8()?)?, r.string()?));
        }
        Ok(ReadTables { peers, names })
    }
    fn id(&self, r: &mut Reader) -> R<Id> {
        let p = *self.peers.get(r.u64()? as usize).ok_or(DecodeError)?;
        Ok(Id { peer: p, ctr: r.u32()? })
    }
    fn opt_id(&self, r: &mut Reader) -> R<Option<Id>> {
        Ok(if r.u8()? == 1 { Some(self.id(r)?) } else { None })
    }
    fn name(&self, r: &mut Reader) -> R<(Kind, String)> {
        self.names.get(r.u64()? as usize).cloned().ok_or(DecodeError)
    }
}

/// Join chains of same-peer changes, and runs within them (export only; the log keeps commits).
fn merge_chains(mut changes: Vec<Change>) -> Vec<Change> {
    changes.sort_by_key(|c| (c.peer, c.ctr));
    let mut out: Vec<Change> = Vec::with_capacity(changes.len());
    for ch in changes {
        if let Some(prev) = out.last_mut() {
            let len = prev.len();
            let chained = prev.peer == ch.peer
                && ch.ctr == prev.ctr + len
                && ch.lamport == prev.lamport + len
                && ch.deps.len() == 1
                && ch.deps[0] == Id { peer: prev.peer, ctr: prev.ctr + len - 1 };
            if chained {
                let last_unit = Id { peer: prev.peer, ctr: prev.ctr + len - 1 };
                let mut ops = ch.ops.into_iter();
                if let Some(first) = ops.next() {
                    let joined = match (prev.ops.last_mut(), &first) {
                        (
                            Some(Op { kind: k1, name: n1, body: OpBody::Insert { right: r1, content: c1, .. } }),
                            Op { kind: k2, name: n2, body: OpBody::Insert { left: Some(l2), right: r2, content: c2 } },
                        ) if k1 == k2 && n1 == n2 && *l2 == last_unit && r1 == r2 => match (c1, c2) {
                            (Content::Text(a), Content::Text(b)) => {
                                a.extend_from_slice(b);
                                true
                            }
                            (Content::Values(a), Content::Values(b)) => {
                                a.extend(b.iter().cloned());
                                true
                            }
                            _ => false,
                        },
                        _ => false,
                    };
                    if !joined {
                        prev.ops.push(first);
                    }
                }
                prev.ops.extend(ops);
                continue;
            }
        }
        out.push(ch);
    }
    out
}

pub fn encode_update(changes: &[Change]) -> Vec<u8> {
    encode_blob(None, &VV::new(), changes)
}

fn encode_blob(base: Option<&[u8]>, root: &VV, changes: &[Change]) -> Vec<u8> {
    let mut out = Writer(MAGIC.to_vec());
    match base {
        None => out.0.push(0),
        Some(b) => {
            out.0.push(1);
            put_vv(&mut out, root);
            out.bytes(b);
        }
    }
    let changes = merge_chains(changes.to_vec());
    let mut t = Tables::default();
    let mut w = Writer::new();
    w.u64(changes.len() as u64);
    for ch in &changes {
        let p = t.peer(ch.peer);
        w.u64(p);
        w.u32(ch.ctr);
        w.u32(ch.lamport);
        w.u64(ch.deps.len() as u64);
        for d in &ch.deps {
            t.id(&mut w, *d);
        }
        w.u64(ch.ops.len() as u64);
        let mut ctr = ch.ctr;
        for op in &ch.ops {
            let n = t.name(op.kind, &op.name);
            w.u64(n);
            match &op.body {
                OpBody::Insert { left, right, content } => {
                    // flags: 1 left present, 2 left is this change's previous unit, 4 right present
                    let cont = *left == Some(Id { peer: ch.peer, ctr: ctr.wrapping_sub(1) }) && ctr > 0;
                    let flags = (left.is_some() as u8) | ((cont as u8) << 1) | ((right.is_some() as u8) << 2);
                    w.0.push(flags);
                    if let (Some(l), false) = (left, cont) {
                        t.id(&mut w, *l);
                    }
                    if let Some(r) = right {
                        t.id(&mut w, *r);
                    }
                    put_content(&mut w, content);
                }
                OpBody::Delete { spans } => {
                    w.0.push(8);
                    w.u64(spans.len() as u64);
                    for (id, n) in spans {
                        t.id(&mut w, *id);
                        w.u32(*n);
                    }
                }
                OpBody::Set { key, value } => {
                    w.0.push(if value.is_some() { 9 } else { 10 });
                    w.str(key);
                    if let Some(v) = value {
                        w.str(v);
                    }
                }
            }
            ctr += op.len();
        }
    }
    t.finish(&mut out, w);
    out.0
}

pub fn decode_blob(bytes: &[u8]) -> R<Blob> {
    if bytes.len() < 4 || &bytes[..3] != MAGIC {
        return Err(DecodeError);
    }
    let mut r = Reader::new(&bytes[3..]);
    let (root, base) = match r.u8()? {
        0 => (VV::new(), None),
        1 => {
            let root = get_vv(&mut r)?;
            let mut b = decode_base(r.bytes()?)?;
            b.root = root.clone();
            (root, Some(b))
        }
        _ => return Err(DecodeError),
    };
    let t = ReadTables::read(&mut r)?;
    let n = r.u64()?;
    let mut changes = Vec::new();
    for _ in 0..n {
        let peer = *t.peers.get(r.u64()? as usize).ok_or(DecodeError)?;
        let ctr = r.u32()?;
        let lamport = r.u32()?;
        let nd = r.u64()?;
        let mut deps = Vec::new();
        for _ in 0..nd {
            deps.push(t.id(&mut r)?);
        }
        let no = r.u64()?;
        let mut ops = Vec::new();
        let mut at = ctr;
        for _ in 0..no {
            let (kind, name) = t.name(&mut r)?;
            let flags = r.u8()?;
            let body = match flags {
                0..=7 => {
                    let left = match (flags & 1 != 0, flags & 2 != 0) {
                        (false, _) => None,
                        (true, true) => Some(Id { peer, ctr: at.checked_sub(1).ok_or(DecodeError)? }),
                        (true, false) => Some(t.id(&mut r)?),
                    };
                    let right = if flags & 4 != 0 { Some(t.id(&mut r)?) } else { None };
                    let content = get_content(&mut r)?;
                    if content.len() == 0 || (kind == Kind::Map) {
                        return Err(DecodeError);
                    }
                    OpBody::Insert { left, right, content }
                }
                8 => {
                    let ns = r.u64()?;
                    let mut spans = Vec::new();
                    for _ in 0..ns {
                        spans.push((t.id(&mut r)?, r.u32()?));
                    }
                    OpBody::Delete { spans }
                }
                9 => OpBody::Set { key: r.string()?, value: Some(r.string()?) },
                10 => OpBody::Set { key: r.string()?, value: None },
                _ => return Err(DecodeError),
            };
            let op = Op { kind, name, body };
            at = at.checked_add(op.len()).ok_or(DecodeError)?;
            ops.push(op);
        }
        let ch = Change { peer, ctr, lamport, deps, ops };
        if ch.ops.is_empty() {
            return Err(DecodeError);
        }
        changes.push(ch);
    }
    if !r.done() {
        return Err(DecodeError);
    }
    Ok(Blob { root, base, changes })
}

/// The materialised state at a shallow root. Runs that were split but stayed contiguous are joined.
fn encode_base(next_lamport: u32, frontiers: &[Id], seqs: &BTreeMap<(Kind, String), Seq>, maps: &BTreeMap<String, MapState>) -> Vec<u8> {
    let mut t = Tables::default();
    let mut w = Writer::new();
    w.u32(next_lamport);
    w.u64(frontiers.len() as u64);
    for f in frontiers {
        t.id(&mut w, *f);
    }
    w.u64(seqs.len() as u64);
    for ((kind, name), seq) in seqs {
        let n = t.name(*kind, name);
        w.u64(n);
        let mut runs: Vec<Item> = Vec::new();
        for it in seq.items() {
            if let Some(a) = runs.last_mut() {
                // Origins are kept: an edit made on a state older than the root (a device that missed the
                // compaction) still integrates exactly as it would with full history.
                let joins = a.id.peer == it.id.peer
                    && it.id.ctr == a.id.ctr + a.len
                    && it.left == Some(Id { peer: a.id.peer, ctr: a.id.ctr + a.len - 1 })
                    && it.right == a.right
                    && it.deleted == a.deleted;
                if joins {
                    match (&mut a.content, &it.content) {
                        (Content::Text(x), Content::Text(y)) => x.extend_from_slice(y),
                        (Content::Values(x), Content::Values(y)) => x.extend(y.iter().cloned()),
                        _ => {}
                    }
                    a.len += it.len;
                    continue;
                }
            }
            runs.push(it.clone());
        }
        w.u64(runs.len() as u64);
        for it in &runs {
            t.id(&mut w, it.id);
            t.opt_id(&mut w, it.left);
            t.opt_id(&mut w, it.right);
            if it.deleted {
                w.0.push(0);
                w.u32(it.len);
            } else {
                w.0.push(1);
                put_content(&mut w, &it.content);
            }
        }
    }
    w.u64(maps.len() as u64);
    for (name, m) in maps {
        w.str(name);
        w.u64(m.entries.len() as u64);
        for (k, (l, p, v)) in &m.entries {
            w.str(k);
            w.u32(*l);
            let pi = t.peer(*p);
            w.u64(pi);
            match v {
                Some(v) => {
                    w.0.push(1);
                    w.str(v);
                }
                None => w.0.push(0),
            }
        }
    }
    let mut out = Writer::new();
    t.finish(&mut out, w);
    out.0
}

fn decode_base(bytes: &[u8]) -> R<Base> {
    let mut r = Reader::new(bytes);
    let t = ReadTables::read(&mut r)?;
    let next_lamport = r.u32()?;
    let nf = r.u64()?;
    let mut frontiers = Vec::new();
    for _ in 0..nf {
        frontiers.push(t.id(&mut r)?);
    }
    let mut seqs = BTreeMap::new();
    for _ in 0..r.u64()? {
        let (kind, name) = t.name(&mut r)?;
        let mut items = Vec::new();
        for _ in 0..r.u64()? {
            let id = t.id(&mut r)?;
            let left = t.opt_id(&mut r)?;
            let right = t.opt_id(&mut r)?;
            let (content, len, deleted) = if r.u8()? == 0 {
                let len = r.u32()?;
                let empty = if kind == Kind::Text { Content::Text(Vec::new()) } else { Content::Values(Vec::new()) };
                (empty, len, true)
            } else {
                let c = get_content(&mut r)?;
                let len = c.len();
                (c, len, false)
            };
            if len == 0 {
                return Err(DecodeError);
            }
            items.push(Item { id, left, right, content, len, deleted });
        }
        seqs.insert((kind, name), Seq::from_items(items));
    }
    let mut maps = BTreeMap::new();
    for _ in 0..r.u64()? {
        let name = r.string()?;
        let mut m = MapState::default();
        for _ in 0..r.u64()? {
            let k = r.string()?;
            let l = r.u32()?;
            let p = *t.peers.get(r.u64()? as usize).ok_or(DecodeError)?;
            let v = if r.u8()? == 1 { Some(r.string()?) } else { None };
            m.entries.insert(k, (l, p, v));
        }
        maps.insert(name, m);
    }
    if !r.done() {
        return Err(DecodeError);
    }
    Ok(Base { next_lamport, frontiers, seqs, maps, root: VV::new(), bytes: bytes.to_vec() })
}

pub fn put_vv(w: &mut Writer, vv: &VV) {
    let live: Vec<_> = vv.iter().filter(|(_, &n)| n > 0).collect();
    w.u64(live.len() as u64);
    for (p, n) in live {
        w.u64(*p);
        w.u32(*n);
    }
}

pub fn get_vv(r: &mut Reader) -> R<VV> {
    let mut vv = VV::new();
    for _ in 0..r.u64()? {
        let p = r.u64()?;
        let n = r.u32()?;
        if n > 0 {
            vv.insert(p, n);
        }
    }
    Ok(vv)
}

fn put_content(w: &mut Writer, c: &Content) {
    match c {
        Content::Text(t) => {
            w.0.push(0);
            w.u16s(t);
        }
        Content::Values(v) => {
            w.0.push(1);
            w.u64(v.len() as u64);
            for s in v {
                w.str(s);
            }
        }
    }
}

fn get_content(r: &mut Reader) -> R<Content> {
    Ok(match r.u8()? {
        0 => Content::Text(r.u16s()?),
        1 => {
            let n = r.u64()?;
            let mut v = Vec::new();
            for _ in 0..n {
                v.push(r.string()?);
            }
            Content::Values(v)
        }
        _ => return Err(DecodeError),
    })
}
