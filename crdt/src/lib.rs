//! rtse-crdt: a small CRDT (text, list, map) for the RTSE sync engine, compiled to WASM.
//! The JS side (packages/sdk/src/crdt.ts) talks to it through the C ABI below: documents are
//! handles, inputs are (ptr, len) byte ranges in linear memory, and byte outputs are left in a
//! return buffer the caller reads with `ret_ptr` and the returned length.

pub mod doc;
pub mod enc;
pub mod seq;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Id {
    pub peer: u64,
    pub ctr: u32,
}

use doc::{Doc, Kind, VV};
use enc::{Reader, Writer};
use seq::Content;

static mut DOCS: Vec<Option<Doc>> = Vec::new();
static mut RET: Vec<u8> = Vec::new();

#[allow(static_mut_refs)]
fn docs() -> &'static mut Vec<Option<Doc>> {
    unsafe { &mut DOCS } // single-threaded WASM: one caller at a time
}

#[allow(static_mut_refs)]
fn ret(bytes: Vec<u8>) -> i32 {
    let n = bytes.len() as i32;
    unsafe { RET = bytes };
    n
}

fn doc(h: u32) -> Option<&'static mut Doc> {
    docs().get_mut(h as usize).and_then(|d| d.as_mut())
}

unsafe fn slice<'a>(p: *const u8, n: usize) -> &'a [u8] {
    if n == 0 { &[] } else { std::slice::from_raw_parts(p, n) }
}

unsafe fn string(p: *const u8, n: usize) -> String {
    String::from_utf8_lossy(slice(p, n)).into_owned()
}

fn kind(k: u32) -> Kind {
    match k {
        1 => Kind::List,
        _ => Kind::Text,
    }
}

fn peer(hi: u32, lo: u32) -> u64 {
    ((hi as u64) << 32) | lo as u64
}

fn decode_vv(b: &[u8]) -> Option<VV> {
    let mut r = Reader::new(b);
    let vv = doc::get_vv(&mut r).ok()?;
    r.done().then_some(vv)
}

fn encode_vv(vv: &VV) -> Vec<u8> {
    let mut w = Writer::new();
    doc::put_vv(&mut w, vv);
    w.0
}

#[no_mangle]
pub extern "C" fn alloc(n: usize) -> *mut u8 {
    let mut v = Vec::<u8>::with_capacity(n.max(1));
    let p = v.as_mut_ptr();
    std::mem::forget(v);
    p
}

#[no_mangle]
pub unsafe extern "C" fn dealloc(p: *mut u8, n: usize) {
    drop(Vec::from_raw_parts(p, 0, n.max(1)));
}

#[no_mangle]
#[allow(static_mut_refs)]
pub extern "C" fn ret_ptr() -> *const u8 {
    unsafe { RET.as_ptr() }
}

#[no_mangle]
pub extern "C" fn doc_new(hi: u32, lo: u32) -> u32 {
    let d = Some(Doc::new(peer(hi, lo)));
    let all = docs();
    if let Some(i) = all.iter().position(|d| d.is_none()) {
        all[i] = d;
        return i as u32;
    }
    all.push(d);
    (all.len() - 1) as u32
}

#[no_mangle]
pub extern "C" fn doc_free(h: u32) {
    if let Some(slot) = docs().get_mut(h as usize) {
        *slot = None;
    }
}

#[no_mangle]
pub extern "C" fn doc_set_peer(h: u32, hi: u32, lo: u32) {
    if let Some(d) = doc(h) {
        d.peer = peer(hi, lo);
    }
}

/// Copy of `h` with another peer id (staged ops must be committed first).
#[no_mangle]
pub extern "C" fn doc_fork(h: u32, hi: u32, lo: u32) -> i32 {
    let Some(d) = doc(h) else { return -1 };
    let mut f = d.clone();
    f.peer = peer(hi, lo);
    let all = docs();
    all.push(Some(f));
    (all.len() - 1) as i32
}

/// Insert UTF-16 text (kind 0, `data` = little-endian code units) or one JSON value (kind 1).
#[no_mangle]
pub unsafe extern "C" fn seq_insert(h: u32, k: u32, np: *const u8, nl: usize, pos: u32, dp: *const u8, dl: usize) {
    let Some(d) = doc(h) else { return };
    let data = slice(dp, dl);
    let content = match kind(k) {
        Kind::Text => Content::Text(data.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect()),
        _ => Content::Values(vec![String::from_utf8_lossy(data).into_owned()]),
    };
    d.seq_insert(kind(k), &string(np, nl), pos, content);
}

#[no_mangle]
pub unsafe extern "C" fn seq_delete(h: u32, k: u32, np: *const u8, nl: usize, pos: u32, len: u32) {
    if let Some(d) = doc(h) {
        d.seq_delete(kind(k), &string(np, nl), pos, len);
    }
}

#[no_mangle]
pub unsafe extern "C" fn seq_len(h: u32, k: u32, np: *const u8, nl: usize) -> u32 {
    doc(h).and_then(|d| d.seqs.get(&(kind(k), string(np, nl)))).map(|s| s.visible_len()).unwrap_or(0)
}

/// Text as little-endian UTF-16 bytes (kind 0), or the list as a JSON array (kind 1).
#[no_mangle]
pub unsafe extern "C" fn seq_read(h: u32, k: u32, np: *const u8, nl: usize) -> i32 {
    let Some(d) = doc(h) else { return -1 };
    let Some(s) = d.seqs.get(&(kind(k), string(np, nl))) else {
        return ret(if kind(k) == Kind::Text { Vec::new() } else { b"[]".to_vec() });
    };
    match kind(k) {
        Kind::Text => ret(s.text().iter().flat_map(|c| c.to_le_bytes()).collect()),
        _ => ret(format!("[{}]", s.values().join(",")).into_bytes()),
    }
}

/// Set (has = 1) or delete (has = 0) a key; the value is JSON text.
#[no_mangle]
pub unsafe extern "C" fn map_set(h: u32, np: *const u8, nl: usize, kp: *const u8, kl: usize, vp: *const u8, vl: usize, has: u32) {
    if let Some(d) = doc(h) {
        d.map_set(&string(np, nl), &string(kp, kl), (has == 1).then(|| string(vp, vl)));
    }
}

/// The map as a JSON object (values are stored as JSON text).
#[no_mangle]
pub unsafe extern "C" fn map_read(h: u32, np: *const u8, nl: usize) -> i32 {
    let Some(d) = doc(h) else { return -1 };
    let mut out = String::from("{");
    if let Some(m) = d.maps.get(&string(np, nl)) {
        let mut first = true;
        for (k, (_, _, v)) in &m.entries {
            let Some(v) = v else { continue };
            if !first {
                out.push(',');
            }
            first = false;
            json_str(&mut out, k);
            out.push(':');
            out.push_str(v);
        }
    }
    out.push('}');
    ret(out.into_bytes())
}

fn json_str(out: &mut String, s: &str) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
}

/// Containers that exist: `kind name\n` lines (kind 0 text, 1 list, 2 map).
#[no_mangle]
pub extern "C" fn containers(h: u32) -> i32 {
    let Some(d) = doc(h) else { return -1 };
    let mut out = String::new();
    for (k, n) in d.seqs.keys() {
        out.push_str(&format!("{} {}\n", *k as u8, n));
    }
    for n in d.maps.keys() {
        out.push_str(&format!("2 {}\n", n));
    }
    ret(out.into_bytes())
}

/// Seal staged ops; returns the update's length (0 if nothing was staged).
#[no_mangle]
pub extern "C" fn commit(h: u32) -> i32 {
    match doc(h).and_then(|d| d.commit()) {
        Some(u) => ret(u),
        None => 0,
    }
}

/// 0 on success, -1 if the bytes are malformed or a snapshot can't be placed.
#[no_mangle]
pub unsafe extern "C" fn import(h: u32, p: *const u8, n: usize) -> i32 {
    match doc(h).map(|d| d.import(slice(p, n))) {
        Some(Ok(())) => 0,
        _ => -1,
    }
}

/// Updates since an encoded version (empty = everything). -1 if it predates a shallow root.
#[no_mangle]
pub unsafe extern "C" fn export_since(h: u32, p: *const u8, n: usize) -> i32 {
    let Some(d) = doc(h) else { return -1 };
    let Some(vv) = decode_vv(slice(p, n)) else { return -1 };
    match d.export_since(&vv) {
        Ok(b) => ret(b),
        Err(()) => -1,
    }
}

#[no_mangle]
pub extern "C" fn snapshot(h: u32) -> i32 {
    doc(h).map(|d| ret(d.snapshot())).unwrap_or(-1)
}

/// Shallow snapshot rooted at an encoded version; -1 if there is nothing to cut or the root is invalid.
#[no_mangle]
pub unsafe extern "C" fn shallow_snapshot(h: u32, p: *const u8, n: usize) -> i32 {
    let Some(d) = doc(h) else { return -1 };
    let Some(vv) = decode_vv(slice(p, n)) else { return -1 };
    match d.shallow_snapshot(&vv) {
        Some(b) => ret(b),
        None => -1,
    }
}

#[no_mangle]
pub extern "C" fn version(h: u32) -> i32 {
    doc(h).map(|d| ret(encode_vv(&d.vv))).unwrap_or(-1)
}

/// The shallow root (empty for a doc with full history).
#[no_mangle]
pub extern "C" fn shallow_root(h: u32) -> i32 {
    doc(h).map(|d| ret(encode_vv(&d.root))).unwrap_or(-1)
}

/// The oldest version an encoded update's changes depend on, resolved against this doc's log.
#[no_mangle]
pub unsafe extern "C" fn update_start(h: u32, p: *const u8, n: usize) -> i32 {
    let Some(d) = doc(h) else { return -1 };
    let Ok(blob) = doc::decode_blob(slice(p, n)) else { return -1 };
    let mut out: Option<VV> = None;
    for ch in &blob.changes {
        let mut deps = ch.deps.clone();
        if ch.ctr > 0 {
            deps.push(Id { peer: ch.peer, ctr: ch.ctr - 1 }); // the peer's own previous op
        }
        let v = d.vv_of(&deps);
        out = Some(match out {
            None => v,
            Some(o) => o.iter().filter_map(|(&p, &a)| v.get(&p).map(|&b| (p, a.min(b)))).filter(|&(_, n)| n > 0).collect(),
        });
    }
    ret(encode_vv(&out.unwrap_or_default()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text(d: &Doc) -> String {
        d.seqs.get(&(Kind::Text, "t".into())).map(|s| String::from_utf16_lossy(&s.text())).unwrap_or_default()
    }
    fn ins(d: &mut Doc, pos: u32, s: &str) {
        d.seq_insert(Kind::Text, "t", pos, Content::Text(s.encode_utf16().collect()));
    }

    #[test]
    fn concurrent_text_converges() {
        let mut a = Doc::new(1);
        let mut b = Doc::new(2);
        ins(&mut a, 0, "hello");
        let u = a.commit().unwrap();
        b.import(&u).unwrap();
        ins(&mut a, 5, " world");
        ins(&mut b, 0, ">> ");
        let ua = a.commit().unwrap();
        let ub = b.commit().unwrap();
        a.import(&ub).unwrap();
        b.import(&ua).unwrap();
        assert_eq!(text(&a), text(&b));
        assert_eq!(text(&a), ">> hello world");
    }

    #[test]
    fn same_position_inserts_do_not_interleave() {
        let mut a = Doc::new(1);
        let mut b = Doc::new(2);
        ins(&mut a, 0, "aaa");
        ins(&mut b, 0, "bbb");
        let ua = a.commit().unwrap();
        let ub = b.commit().unwrap();
        a.import(&ub).unwrap();
        b.import(&ua).unwrap();
        assert_eq!(text(&a), text(&b));
        assert!(text(&a) == "aaabbb" || text(&a) == "bbbaaa");
    }

    #[test]
    fn out_of_order_and_duplicate_imports() {
        let mut a = Doc::new(1);
        let mut us = Vec::new();
        for (i, c) in "abcdef".chars().enumerate() {
            ins(&mut a, i as u32, &c.to_string());
            us.push(a.commit().unwrap());
        }
        a.seq_delete(Kind::Text, "t", 1, 2);
        us.push(a.commit().unwrap());
        let mut b = Doc::new(2);
        for u in us.iter().rev().chain(us.iter()) {
            b.import(u).unwrap();
        }
        assert_eq!(text(&b), "adef");
    }

    #[test]
    fn map_last_writer_wins_by_lamport() {
        let mut a = Doc::new(1);
        let mut b = Doc::new(2);
        a.map_set("m", "k", Some("1".into()));
        let u1 = a.commit().unwrap();
        b.import(&u1).unwrap();
        b.map_set("m", "k", Some("2".into())); // saw a's write: later
        let u2 = b.commit().unwrap();
        a.import(&u2).unwrap();
        assert_eq!(a.maps["m"].entries["k"].2.as_deref(), Some("2"));
        assert_eq!(b.maps["m"].entries["k"].2.as_deref(), Some("2"));
    }

    #[test]
    fn export_since_and_snapshot_roundtrip() {
        let mut a = Doc::new(1);
        ins(&mut a, 0, "abc");
        a.commit();
        let v = a.vv.clone();
        ins(&mut a, 3, "def");
        a.commit();
        let mut b = Doc::new(2);
        b.import(&a.export_since(&VV::new()).unwrap()).unwrap();
        assert_eq!(text(&b), "abcdef");
        let delta = a.export_since(&v).unwrap();
        let mut c = Doc::new(3);
        c.import(&a.export_since(&VV::new()).unwrap()).unwrap();
        c.import(&delta).unwrap();
        assert_eq!(text(&c), "abcdef");
        let mut d = Doc::new(4);
        d.import(&a.snapshot()).unwrap();
        assert_eq!(text(&d), "abcdef");
    }

    #[test]
    fn shallow_snapshot_keeps_state_and_merges_later_edits() {
        let mut a = Doc::new(1);
        let mut b = Doc::new(2);
        ins(&mut a, 0, "hello");
        a.seq_delete(Kind::Text, "t", 0, 1);
        let u = a.commit().unwrap();
        b.import(&u).unwrap();
        let root = a.vv.clone();
        ins(&mut b, 4, "!"); // queued on b, after the root
        let ub = b.commit().unwrap();
        ins(&mut a, 0, "J");
        a.commit();
        let snap = a.shallow_snapshot(&root).unwrap();
        let mut c = Doc::new(3);
        c.import(&snap).unwrap();
        assert!(!c.root.is_empty());
        assert_eq!(text(&c), "Jello");
        c.import(&ub).unwrap();
        a.import(&ub).unwrap();
        assert_eq!(text(&c), text(&a));
        // A snapshot of the shallow doc carries its base.
        let mut d = Doc::new(4);
        d.import(&c.snapshot()).unwrap();
        assert_eq!(text(&d), text(&c));
        // A replica older than the root cannot use the delta.
        assert!(c.export_since(&VV::new()).is_err());
    }

    #[test]
    fn offline_edits_join_a_compacted_doc() {
        let mut a = Doc::new(1);
        ins(&mut a, 0, "hello");
        a.commit();
        let snap = a.shallow_snapshot(&a.vv.clone()).unwrap();
        let mut fresh = Doc::new(2); // edited offline before its first sync, so it lacks the root
        ins(&mut fresh, 0, "xy");
        let mine = fresh.commit().unwrap();
        fresh.import(&snap).unwrap();
        a.import(&mine).unwrap();
        assert_eq!(text(&fresh), text(&a));
        assert_eq!(text(&fresh).len(), 7);
        ins(&mut fresh, 0, "z"); // counters continue after the rebuild
        a.import(&fresh.commit().unwrap()).unwrap();
        assert_eq!(text(&fresh), text(&a));
        // A doc whose own history is cut at a root the snapshot lacks can't be rebuilt: refused, untouched.
        let mut b = Doc::new(4);
        ins(&mut b, 0, "q");
        b.commit();
        let mut other = Doc::new(3);
        other.import(&b.shallow_snapshot(&b.vv.clone()).unwrap()).unwrap();
        assert!(other.import(&snap).is_err());
        assert_eq!(text(&other), "q");
    }

    #[test]
    fn update_start_is_the_version_before_the_change() {
        let mut a = Doc::new(1);
        ins(&mut a, 0, "ab");
        a.commit();
        let before = a.vv.clone();
        ins(&mut a, 2, "c");
        let u = a.commit().unwrap();
        let blob = doc::decode_blob(&u).unwrap();
        let ch = &blob.changes[0];
        let mut deps = ch.deps.clone();
        deps.push(Id { peer: 1, ctr: ch.ctr - 1 });
        assert_eq!(a.vv_of(&deps), before);
    }

    #[test]
    fn malformed_input_is_an_error_not_a_panic() {
        let mut a = Doc::new(1);
        assert!(a.import(b"").is_err());
        assert!(a.import(b"rc2\x00\xff\xff\xff").is_err());
        assert!(a.import(b"rc2\x01\x05").is_err());
        assert!(a.import(b"rc2\x00\x00\x00\x01\x05").is_err());
    }
}
