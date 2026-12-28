//! Sequence CRDT (YATA, as in Yjs) for text and lists. Items are runs of consecutive units
//! from one peer; a run is split when an insert or delete lands inside it.
//!
//! Layout: items live in chunks of at most `MAX` items, each chunk caching its visible length,
//! so position lookups and inserts cost O(chunks + MAX) instead of shifting one huge vector.
//! `index` maps each run's first unit to the stable id of the chunk holding it.

use std::collections::{BTreeMap, HashMap};

use crate::Id;

const MAX: usize = 128;

#[derive(Clone, Debug, PartialEq)]
pub enum Content {
    Text(Vec<u16>),      // UTF-16 code units, the unit JS strings index by
    Values(Vec<String>), // JSON-encoded list values
}

impl Content {
    pub fn len(&self) -> u32 {
        match self {
            Content::Text(t) => t.len() as u32,
            Content::Values(v) => v.len() as u32,
        }
    }
    fn split_off(&mut self, at: u32) -> Content {
        match self {
            Content::Text(t) => Content::Text(t.split_off(at as usize)),
            Content::Values(v) => Content::Values(v.split_off(at as usize)),
        }
    }
    pub fn slice(&self, from: u32) -> Content {
        match self {
            Content::Text(t) => Content::Text(t[from as usize..].to_vec()),
            Content::Values(v) => Content::Values(v[from as usize..].to_vec()),
        }
    }
    fn empty_like(&self) -> Content {
        match self {
            Content::Text(_) => Content::Text(Vec::new()),
            Content::Values(_) => Content::Values(Vec::new()),
        }
    }
}

#[derive(Clone, Debug)]
pub struct Item {
    pub id: Id,
    pub left: Option<Id>,  // origin of the first unit; unit k > 0 has origin id + k - 1
    pub right: Option<Id>, // origin right, shared by every unit of the run
    pub content: Content,  // emptied once deleted; `len` keeps the length
    pub len: u32,
    pub deleted: bool,
}

impl Item {
    fn contains(&self, id: Id) -> bool {
        id.peer == self.id.peer && id.ctr >= self.id.ctr && id.ctr < self.id.ctr + self.len
    }
    fn visible(&self) -> u32 {
        if self.deleted { 0 } else { self.len }
    }
}

#[derive(Clone, Debug)]
struct Chunk {
    key: u32, // stable id, what `index` points at
    items: Vec<Item>,
    visible: u32,
}

/// A position in the sequence: chunk index and item index within it.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Pos {
    c: usize,
    i: usize,
}

#[derive(Clone, Debug, Default)]
pub struct Seq {
    chunks: Vec<Chunk>,
    index: HashMap<u64, BTreeMap<u32, u32>>, // peer -> run start ctr -> chunk key
    next_key: u32,
}

impl Seq {
    // ---- index ---------------------------------------------------------------------------

    fn chunk_of(&self, key: u32) -> usize {
        self.chunks.iter().position(|c| c.key == key).expect("indexed chunk exists")
    }

    fn locate(&self, id: Id) -> Option<Pos> {
        let (_, &key) = self.index.get(&id.peer)?.range(..=id.ctr).next_back()?;
        let c = self.chunk_of(key);
        let i = self.chunks[c].items.iter().position(|it| it.contains(id))?;
        Some(Pos { c, i })
    }

    fn index_item(&mut self, key: u32, id: Id) {
        self.index.entry(id.peer).or_default().insert(id.ctr, key);
    }

    fn get(&self, p: Pos) -> &Item {
        &self.chunks[p.c].items[p.i]
    }

    /// The position after `p`, or None at the end.
    fn next(&self, p: Pos) -> Option<Pos> {
        if p.i + 1 < self.chunks[p.c].items.len() {
            return Some(Pos { c: p.c, i: p.i + 1 });
        }
        (p.c + 1..self.chunks.len()).find(|&c| !self.chunks[c].items.is_empty()).map(|c| Pos { c, i: 0 })
    }

    fn end(&self) -> Pos {
        Pos { c: self.chunks.len(), i: 0 }
    }

    fn first(&self) -> Pos {
        (0..self.chunks.len()).find(|&c| !self.chunks[c].items.is_empty()).map(|c| Pos { c, i: 0 }).unwrap_or(self.end())
    }

    // ---- structure -----------------------------------------------------------------------

    /// Split the item at `p` so that a new item starts at unit offset `at`; returns the position of that unit.
    fn split(&mut self, p: Pos, at: u32) -> Pos {
        let len = self.get(p).len;
        if at == 0 {
            return p;
        }
        if at >= len {
            return self.next(p).unwrap_or(self.end());
        }
        let key = self.chunks[p.c].key;
        let it = &mut self.chunks[p.c].items[p.i];
        let rest = Item {
            id: Id { peer: it.id.peer, ctr: it.id.ctr + at },
            left: Some(Id { peer: it.id.peer, ctr: it.id.ctr + at - 1 }),
            right: it.right,
            content: if it.deleted { it.content.clone() } else { it.content.split_off(at) },
            len: it.len - at,
            deleted: it.deleted,
        };
        it.len = at;
        let rid = rest.id;
        self.chunks[p.c].items.insert(p.i + 1, rest);
        self.index_item(key, rid);
        let q = Pos { c: p.c, i: p.i + 1 };
        self.rebalance(q)
    }

    /// Insert before `p` (or at the end).
    fn insert_at(&mut self, p: Pos, item: Item) {
        let vis = item.visible();
        let id = item.id;
        let c = if p.c >= self.chunks.len() {
            if self.chunks.last().map_or(true, |c| c.items.len() >= MAX) {
                let key = self.new_key();
                self.chunks.push(Chunk { key, items: Vec::new(), visible: 0 });
            }
            let c = self.chunks.len() - 1;
            self.chunks[c].items.push(item);
            c
        } else {
            self.chunks[p.c].items.insert(p.i, item);
            p.c
        };
        self.chunks[c].visible += vis;
        let key = self.chunks[c].key;
        self.index_item(key, id);
        self.rebalance(Pos { c, i: 0 });
    }

    fn new_key(&mut self) -> u32 {
        self.next_key += 1;
        self.next_key
    }

    /// Keep chunks at most MAX items: split a full one in half. Returns `p` adjusted for the move.
    fn rebalance(&mut self, p: Pos) -> Pos {
        if self.chunks[p.c].items.len() <= MAX {
            return p;
        }
        let half = self.chunks[p.c].items.len() / 2;
        let moved: Vec<Item> = self.chunks[p.c].items.split_off(half);
        let key = self.new_key();
        let vis: u32 = moved.iter().map(|i| i.visible()).sum();
        self.chunks[p.c].visible -= vis;
        for it in &moved {
            self.index.entry(it.id.peer).or_default().insert(it.id.ctr, key);
        }
        self.chunks.insert(p.c + 1, Chunk { key, items: moved, visible: vis });
        if p.i >= half { Pos { c: p.c + 1, i: p.i - half } } else { p }
    }

    /// Position of the item that starts right after unit `id` (splitting if needed).
    fn after(&mut self, id: Id) -> Option<Pos> {
        let p = self.locate(id)?;
        let off = id.ctr - self.get(p).id.ctr;
        Some(self.split(p, off + 1))
    }

    /// Position of the item that starts at unit `id` (splitting if needed).
    fn at(&mut self, id: Id) -> Option<Pos> {
        let p = self.locate(id)?;
        let off = id.ctr - self.get(p).id.ctr;
        Some(self.split(p, off))
    }

    // ---- CRDT ----------------------------------------------------------------------------

    /// YATA integration of a remote or local run. Origins must already be present (causal delivery).
    pub fn integrate(&mut self, item: Item) -> Result<(), ()> {
        // Split at the right origin first: splitting moves positions, so `start` is resolved afterwards.
        let right_id = item.right;
        if let Some(r) = right_id {
            self.at(r).ok_or(())?;
        }
        let start = match item.left {
            Some(l) => self.after(l).ok_or(())?,
            None => self.first(),
        };
        // Conflict resolution over the units between the origins (Yjs: itemsBeforeOrigin / conflictingItems).
        let mut dest = start;
        let mut before: Vec<(u64, u32, u32)> = Vec::new();
        let mut conflicting: Vec<(u64, u32, u32)> = Vec::new();
        let seen = |v: &Vec<(u64, u32, u32)>, id: Id| v.iter().any(|&(p, c, n)| p == id.peer && id.ctr >= c && id.ctr < c + n);
        let mut o = Some(start).filter(|p| p.c < self.chunks.len());
        while let Some(p) = o {
            let other = self.get(p);
            if Some(other.id) == right_id {
                break;
            }
            let run = (other.id.peer, other.id.ctr, other.len);
            before.push(run);
            conflicting.push(run);
            if other.left == item.left {
                if other.id.peer < item.id.peer {
                    dest = self.next(p).unwrap_or(self.end());
                    conflicting.clear();
                } else if other.right == item.right {
                    break;
                }
            } else if let Some(l) = other.left.filter(|&l| seen(&before, l)) {
                if !seen(&conflicting, l) {
                    dest = self.next(p).unwrap_or(self.end());
                    conflicting.clear();
                }
            } else {
                break;
            }
            o = self.next(p);
        }
        self.insert_at(dest, item);
        Ok(())
    }

    pub fn visible_len(&self) -> u32 {
        self.chunks.iter().map(|c| c.visible).sum()
    }

    /// Origins for a local insert at visible position `pos`: the units on either side of the gap.
    pub fn origins_at(&mut self, pos: u32) -> (Option<Id>, Option<Id>) {
        if pos == 0 {
            let f = self.first();
            return (None, (f.c < self.chunks.len()).then(|| self.get(f).id));
        }
        let mut left = pos;
        for c in 0..self.chunks.len() {
            if left > self.chunks[c].visible {
                left -= self.chunks[c].visible;
                continue;
            }
            for i in 0..self.chunks[c].items.len() {
                let it = &self.chunks[c].items[i];
                let v = it.visible();
                if v == 0 {
                    continue;
                }
                if left <= v {
                    let l = Id { peer: it.id.peer, ctr: it.id.ctr + left - 1 };
                    let n = self.split(Pos { c, i }, left);
                    return (Some(l), (n.c < self.chunks.len()).then(|| self.get(n).id));
                }
                left -= v;
            }
        }
        let last = self.chunks.iter().rev().find_map(|c| c.items.last());
        (last.map(|it| Id { peer: it.id.peer, ctr: it.id.ctr + it.len - 1 }), None)
    }

    /// Unit id spans `(start, len)` of the visible range `pos..pos+len`.
    pub fn spans(&self, mut pos: u32, mut len: u32) -> Vec<(Id, u32)> {
        let mut out = Vec::new();
        for ch in &self.chunks {
            if len == 0 {
                break;
            }
            if pos >= ch.visible {
                pos -= ch.visible;
                continue;
            }
            for it in &ch.items {
                if len == 0 {
                    break;
                }
                let v = it.visible();
                if pos >= v {
                    pos -= v;
                    continue;
                }
                let n = (v - pos).min(len);
                out.push((Id { peer: it.id.peer, ctr: it.id.ctr + pos }, n));
                len -= n;
                pos = 0;
            }
        }
        out
    }

    /// Mark a span deleted. Units already deleted, or unknown (impossible under causal delivery), are skipped.
    pub fn delete(&mut self, start: Id, len: u32) {
        let mut ctr = start.ctr;
        let end = start.ctr + len;
        while ctr < end {
            let Some(p) = self.at(Id { peer: start.peer, ctr }) else { return };
            let take = self.get(p).len.min(end - ctr);
            self.split(p, take);
            // The split may have rebalanced chunks: find the run again by id.
            let Some(p) = self.locate(Id { peer: start.peer, ctr }) else { return };
            let it = &mut self.chunks[p.c].items[p.i];
            if !it.deleted {
                it.deleted = true;
                it.content = it.content.empty_like();
                let n = it.len;
                self.chunks[p.c].visible -= n;
            }
            ctr += take;
        }
    }

    pub fn items(&self) -> impl Iterator<Item = &Item> {
        self.chunks.iter().flat_map(|c| c.items.iter())
    }

    pub fn item_count(&self) -> usize {
        self.chunks.iter().map(|c| c.items.len()).sum()
    }

    /// Rebuild from items in document order (decoding a base state).
    pub fn from_items(items: Vec<Item>) -> Seq {
        let mut s = Seq::default();
        for it in items {
            let end = s.end();
            s.insert_at(end, it);
        }
        s
    }

    pub fn text(&self) -> Vec<u16> {
        let mut out = Vec::new();
        for it in self.items() {
            if let (false, Content::Text(t)) = (it.deleted, &it.content) {
                out.extend_from_slice(t);
            }
        }
        out
    }

    pub fn values(&self) -> Vec<&str> {
        let mut out = Vec::new();
        for it in self.items() {
            if let (false, Content::Values(v)) = (it.deleted, &it.content) {
                out.extend(v.iter().map(|s| s.as_str()));
            }
        }
        out
    }
}
