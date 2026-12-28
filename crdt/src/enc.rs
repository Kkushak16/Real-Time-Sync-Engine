//! Compact binary encoding: LEB128 varints and length-prefixed bytes. Decoding never panics.

pub struct Writer(pub Vec<u8>);

impl Writer {
    pub fn new() -> Self {
        Writer(Vec::new())
    }
    pub fn u64(&mut self, mut v: u64) {
        loop {
            let b = (v & 0x7f) as u8;
            v >>= 7;
            if v == 0 {
                self.0.push(b);
                return;
            }
            self.0.push(b | 0x80);
        }
    }
    pub fn u32(&mut self, v: u32) {
        self.u64(v as u64)
    }
    pub fn bytes(&mut self, b: &[u8]) {
        self.u64(b.len() as u64);
        self.0.extend_from_slice(b);
    }
    pub fn str(&mut self, s: &str) {
        self.bytes(s.as_bytes())
    }
    pub fn u16s(&mut self, s: &[u16]) {
        self.u64(s.len() as u64);
        for &c in s {
            self.u64(c as u64);
        }
    }
}

#[derive(Debug)]
pub struct DecodeError;

pub type R<T> = Result<T, DecodeError>;

pub struct Reader<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> Reader<'a> {
    pub fn new(buf: &'a [u8]) -> Self {
        Reader { buf, pos: 0 }
    }
    pub fn done(&self) -> bool {
        self.pos >= self.buf.len()
    }
    pub fn u8(&mut self) -> R<u8> {
        let b = *self.buf.get(self.pos).ok_or(DecodeError)?;
        self.pos += 1;
        Ok(b)
    }
    pub fn u64(&mut self) -> R<u64> {
        let mut v = 0u64;
        for shift in (0..64).step_by(7) {
            let b = self.u8()?;
            v |= ((b & 0x7f) as u64) << shift;
            if b & 0x80 == 0 {
                return Ok(v);
            }
        }
        Err(DecodeError)
    }
    pub fn u32(&mut self) -> R<u32> {
        u32::try_from(self.u64()?).map_err(|_| DecodeError)
    }
    pub fn bytes(&mut self) -> R<&'a [u8]> {
        let n = self.u64()? as usize;
        let end = self.pos.checked_add(n).ok_or(DecodeError)?;
        let s = self.buf.get(self.pos..end).ok_or(DecodeError)?;
        self.pos = end;
        Ok(s)
    }
    pub fn string(&mut self) -> R<String> {
        String::from_utf8(self.bytes()?.to_vec()).map_err(|_| DecodeError)
    }
    pub fn u16s(&mut self) -> R<Vec<u16>> {
        let n = self.u64()? as usize;
        // Each unit takes at least one byte, so a count beyond the remaining bytes is malformed.
        if n > self.buf.len().saturating_sub(self.pos) {
            return Err(DecodeError);
        }
        let mut out = Vec::with_capacity(n);
        for _ in 0..n {
            out.push(u16::try_from(self.u64()?).map_err(|_| DecodeError)?);
        }
        Ok(out)
    }
}
