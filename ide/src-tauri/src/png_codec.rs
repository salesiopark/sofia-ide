//! Pure-Rust PNG decoder/encoder matching `sofia-host-pixel/ide/app/png.js`:
//! - Validates every chunk CRC-32, 64 MiB file / 64M pixel limits, and zlib max output bound.
//! - Decodes Grey(0), RGB(2), Palette(3)+tRNS, Grey+Alpha(4), RGBA(6) at 1/2/4/8/16 bits (rounded to 8-bit) and Adam7.
//! - Preserves Latin-1 `tEXt` chunks (`sofia-dot`).
//! - Encodes 8-bit non-interlaced RGBA PNG with Latin-1 `tEXt` chunks at configurable zlib level (1 for drafts, 6 for save).

use std::collections::HashMap;
use std::io::{Read, Write};

use flate2::read::ZlibDecoder;
use flate2::write::ZlibEncoder;
use flate2::Compression;

const SIGNATURE: [u8; 8] = [137, 80, 78, 71, 13, 10, 26, 10];
const MAX_PIXELS: u64 = 64 * 1024 * 1024;
const ADAM7: [(usize, usize, usize, usize); 7] = [
    (0, 0, 8, 8),
    (4, 0, 8, 8),
    (0, 4, 4, 8),
    (2, 0, 4, 4),
    (0, 2, 2, 4),
    (1, 0, 2, 2),
    (0, 1, 1, 2),
];

#[derive(Debug, Clone)]
pub struct DecodedPng {
    pub w: u32,
    pub h: u32,
    pub rgba: Vec<u8>,
    pub text: HashMap<String, String>,
    pub depth: u8,
    pub color: u8,
    pub interlace: u8,
}

fn channels_for(color: u8) -> Option<usize> {
    match color {
        0 | 3 => Some(1),
        2 => Some(3),
        4 => Some(2),
        6 => Some(4),
        _ => None,
    }
}

fn valid_depth(color: u8, depth: u8) -> bool {
    match color {
        0 => matches!(depth, 1 | 2 | 4 | 8 | 16),
        2 | 4 | 6 => matches!(depth, 8 | 16),
        3 => matches!(depth, 1 | 2 | 4 | 8),
        _ => false,
    }
}

fn read_u32_be(buf: &[u8], off: usize) -> u32 {
    u32::from_be_bytes([buf[off], buf[off + 1], buf[off + 2], buf[off + 3]])
}

fn read_u16_be(buf: &[u8], off: usize) -> u16 {
    u16::from_be_bytes([buf[off], buf[off + 1]])
}

fn latin1_to_string(bytes: &[u8]) -> String {
    bytes.iter().map(|&b| b as char).collect()
}

fn string_to_latin1(s: &str) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(s.len());
    for ch in s.chars() {
        let code = ch as u32;
        if code > 0xff || code == 0 {
            return Err("PNG의 글 덩이를 쓸 수 없습니다".into());
        }
        out.push(code as u8);
    }
    Ok(out)
}

#[inline]
fn to_u8_rounded(v: u32, depth: u8) -> u8 {
    match depth {
        8 => v as u8,
        16 => ((v * 255 + 32767) / 65535) as u8,
        d => {
            let max = (1u32 << d) - 1;
            ((v * 255 + (max / 2)) / max) as u8
        }
    }
}

pub fn decode_png(buf: &[u8]) -> Result<DecodedPng, String> {
    if buf.len() < 8 || buf[..8] != SIGNATURE {
        return Err("PNG 파일이 아닙니다".into());
    }
    let mut ihdr: Option<(u32, u32, u8, u8, u8)> = None;
    let mut plte: Option<&[u8]> = None;
    let mut trns: Option<&[u8]> = None;
    let mut idat: Vec<u8> = Vec::new();
    let mut text: HashMap<String, String> = HashMap::new();

    let mut i = 8usize;
    while i + 8 <= buf.len() {
        let n = read_u32_be(buf, i) as usize;
        let ctype = &buf[i + 4..i + 8];
        if i.checked_add(12).and_then(|x| x.checked_add(n)).map_or(true, |end| end > buf.len()) {
            return Err("PNG 파일이 잘렸습니다".into());
        }
        let want_crc = read_u32_be(buf, i + 8 + n);
        let got_crc = crc32fast::hash(&buf[i + 4..i + 8 + n]);
        if got_crc != want_crc {
            let name = latin1_to_string(ctype);
            return Err(format!("PNG의 덩이({})가 손상되었습니다(CRC 오류)", name));
        }
        let data = &buf[i + 8..i + 8 + n];
        match ctype {
            b"IHDR" => {
                if n < 13 {
                    return Err("PNG의 머리(IHDR)가 잘못되었습니다".into());
                }
                if data[10] != 0 || data[11] != 0 {
                    return Err("알 수 없는 PNG 압축 방식입니다".into());
                }
                ihdr = Some((
                    read_u32_be(data, 0),
                    read_u32_be(data, 4),
                    data[8],
                    data[9],
                    data[12],
                ));
            }
            b"PLTE" => plte = Some(data),
            b"tRNS" => trns = Some(data),
            b"IDAT" => idat.extend_from_slice(data),
            b"tEXt" => {
                if let Some(z) = data.iter().position(|&b| b == 0) {
                    if z > 0 {
                        text.insert(latin1_to_string(&data[..z]), latin1_to_string(&data[z + 1..]));
                    }
                }
            }
            b"IEND" => break,
            _ => {}
        }
        i += 12 + n;
    }

    let (w, h, depth, color, interlace) = ihdr.ok_or_else(|| "PNG의 머리(IHDR)가 없습니다".to_string())?;
    let channels = channels_for(color).ok_or_else(|| format!("알 수 없는 색 형식의 PNG입니다({})", color))?;
    if !valid_depth(color, depth) {
        return Err(format!("이 색 형식에서는 {}비트 PNG가 없습니다", depth));
    }
    if interlace != 0 && interlace != 1 {
        return Err(format!("알 수 없는 인터레이스 방식입니다({})", interlace));
    }
    if color == 3 && plte.is_none() {
        return Err("팔레트 PNG에 팔레트(PLTE)가 없습니다".into());
    }
    if w < 1 || h < 1 {
        return Err("크기가 0인 PNG입니다".into());
    }
    if (w as u64).saturating_mul(h as u64) > MAX_PIXELS {
        return Err(format!("PNG가 너무 큽니다({} × {})", w, h));
    }

    let w_us = w as usize;
    let h_us = h as usize;
    let passes: Vec<(usize, usize, usize, usize, usize, usize)> = if interlace == 1 {
        ADAM7
            .iter()
            .map(|&(x0, y0, dx, dy)| {
                let pw = if w_us > x0 { (w_us - x0 + dx - 1) / dx } else { 0 };
                let ph = if h_us > y0 { (h_us - y0 + dy - 1) / dy } else { 0 };
                (x0, y0, dx, dy, pw, ph)
            })
            .collect()
    } else {
        vec![(0, 0, 1, 1, w_us, h_us)]
    };

    let mut expected_raw: usize = 0;
    for &(_, _, _, _, pw, ph) in &passes {
        if pw > 0 && ph > 0 {
            let stride = (pw * channels * (depth as usize) + 7) / 8;
            expected_raw = expected_raw
                .checked_add(ph.checked_mul(stride + 1).ok_or("PNG가 너무 큽니다")?)
                .ok_or("PNG가 너무 큽니다")?;
        }
    }

    let max_out = expected_raw.saturating_add(64);
    let mut decoder = ZlibDecoder::new(idat.as_slice()).take((max_out + 1) as u64);
    let mut raw = Vec::with_capacity(expected_raw);
    decoder
        .read_to_end(&mut raw)
        .map_err(|e| format!("PNG의 그림 자료를 풀지 못했습니다({})", e))?;
    if raw.len() > max_out {
        return Err("PNG의 압축을 푼 그림 자료가 너무 큽니다".into());
    }

    let bpp = std::cmp::max(1, (channels * (depth as usize)) >> 3);
    let max_val = (1u32 << depth) - 1;
    let mut rgba = vec![0u8; w_us * h_us * 4];
    let mut at = 0usize;

    for &(x0, y0, dx, dy, pw, ph) in &passes {
        if pw == 0 || ph == 0 {
            continue;
        }
        let stride = (pw * channels * (depth as usize) + 7) / 8;
        if raw.len() < at + ph * (stride + 1) {
            return Err("PNG의 그림 자료가 모자랍니다".into());
        }
        let mut prev = vec![0u8; stride];
        let mut cur = vec![0u8; stride];

        for y in 0..ph {
            let filter = raw[at];
            for x in 0..stride {
                let v = raw[at + 1 + x];
                let a = if x >= bpp { cur[x - bpp] } else { 0 };
                let b = prev[x];
                let c = if x >= bpp { prev[x - bpp] } else { 0 };
                let p = match filter {
                    0 => 0u8,
                    1 => a,
                    2 => b,
                    3 => (((a as u16) + (b as u16)) >> 1) as u8,
                    4 => {
                        let ia = a as i32;
                        let ib = b as i32;
                        let ic = c as i32;
                        let pa = (ib - ic).abs();
                        let pb = (ia - ic).abs();
                        let pc = (ia + ib - 2 * ic).abs();
                        if pa <= pb && pa <= pc {
                            a
                        } else if pb <= pc {
                            b
                        } else {
                            c
                        }
                    }
                    _ => return Err(format!("PNG의 줄 필터가 틀렸습니다({})", filter)),
                };
                cur[x] = v.wrapping_add(p);
            }
            at += stride + 1;

            if color == 6 && depth == 8 && dx == 1 {
                let dst_off = ((y0 + y * dy) * w_us + x0) * 4;
                rgba[dst_off..dst_off + pw * 4].copy_from_slice(&cur[..pw * 4]);
            } else {
                let row_base = (y0 + y * dy) * w_us + x0;
                for x in 0..pw {
                    let (r, g, bl, mut al);
                    match color {
                        0 | 4 => {
                            let v: u32 = match depth {
                                8 => cur[x * channels] as u32,
                                16 => read_u16_be(&cur, x * channels * 2) as u32,
                                _ => {
                                    let bit = x * (depth as usize);
                                    ((cur[bit >> 3] >> (8 - (depth as usize) - (bit & 7))) as u32) & max_val
                                }
                            };
                            let gray = to_u8_rounded(v, depth);
                            r = gray;
                            g = gray;
                            bl = gray;
                            al = 255u8;
                            if color == 4 {
                                let av = if depth == 8 {
                                    cur[x * 2 + 1] as u32
                                } else {
                                    read_u16_be(&cur, (x * 2 + 1) * 2) as u32
                                };
                                al = to_u8_rounded(av, depth);
                            } else if let Some(t) = trns {
                                if t.len() >= 2 && ((read_u16_be(t, 0) as u32) & max_val) == v {
                                    al = 0;
                                }
                            }
                        }
                        2 | 6 => {
                            let base = x * channels;
                            let (rr, gg, bb) = if depth == 8 {
                                (cur[base] as u32, cur[base + 1] as u32, cur[base + 2] as u32)
                            } else {
                                (
                                    read_u16_be(&cur, base * 2) as u32,
                                    read_u16_be(&cur, (base + 1) * 2) as u32,
                                    read_u16_be(&cur, (base + 2) * 2) as u32,
                                )
                            };
                            r = to_u8_rounded(rr, depth);
                            g = to_u8_rounded(gg, depth);
                            bl = to_u8_rounded(bb, depth);
                            al = 255u8;
                            if color == 6 {
                                let aa = if depth == 8 {
                                    cur[base + 3] as u32
                                } else {
                                    read_u16_be(&cur, (base + 3) * 2) as u32
                                };
                                al = to_u8_rounded(aa, depth);
                            } else if let Some(t) = trns {
                                if t.len() >= 6
                                    && ((read_u16_be(t, 0) as u32) & max_val) == rr
                                    && ((read_u16_be(t, 2) as u32) & max_val) == gg
                                    && ((read_u16_be(t, 4) as u32) & max_val) == bb
                                {
                                    al = 0;
                                }
                            }
                        }
                        3 => {
                            let k: usize = if depth == 8 {
                                cur[x] as usize
                            } else {
                                let bit = x * (depth as usize);
                                (((cur[bit >> 3] >> (8 - (depth as usize) - (bit & 7))) as u32) & max_val) as usize
                            };
                            let pal = plte.unwrap();
                            if k * 3 + 2 >= pal.len() {
                                return Err(format!("팔레트에 없는 색 번호입니다({})", k));
                            }
                            r = pal[k * 3];
                            g = pal[k * 3 + 1];
                            bl = pal[k * 3 + 2];
                            al = trns.and_then(|t| t.get(k).copied()).unwrap_or(255);
                        }
                        _ => unreachable!(),
                    }
                    let o = (row_base + x * dx) * 4;
                    rgba[o] = r;
                    rgba[o + 1] = g;
                    rgba[o + 2] = bl;
                    rgba[o + 3] = al;
                }
            }
            std::mem::swap(&mut prev, &mut cur);
        }
    }

    Ok(DecodedPng {
        w,
        h,
        rgba,
        text,
        depth,
        color,
        interlace,
    })
}

fn push_chunk(out: &mut Vec<u8>, ctype: &[u8; 4], data: &[u8]) {
    out.extend_from_slice(&(data.len() as u32).to_be_bytes());
    let crc_start = out.len();
    out.extend_from_slice(ctype);
    out.extend_from_slice(data);
    let crc = crc32fast::hash(&out[crc_start..]);
    out.extend_from_slice(&crc.to_be_bytes());
}

pub fn encode_png(w: u32, h: u32, rgba: &[u8], text: &[(&str, &str)], level: u32) -> Result<Vec<u8>, String> {
    if w < 1 || h < 1 || rgba.len() != (w as usize) * (h as usize) * 4 {
        return Err("PNG로 쓸 그림의 크기가 맞지 않습니다".into());
    }
    let stride = (w as usize) * 4;
    let mut raw = Vec::with_capacity((h as usize) * (stride + 1));
    for y in 0..(h as usize) {
        raw.push(0); // filter = None
        raw.extend_from_slice(&rgba[y * stride..(y + 1) * stride]);
    }

    let mut enc = ZlibEncoder::new(Vec::new(), Compression::new(level.min(9)));
    enc.write_all(&raw).map_err(|e| e.to_string())?;
    let idat = enc.finish().map_err(|e| e.to_string())?;

    let mut out = Vec::with_capacity(64 + idat.len());
    out.extend_from_slice(&SIGNATURE);

    let mut ihdr = [0u8; 13];
    ihdr[0..4].copy_from_slice(&w.to_be_bytes());
    ihdr[4..8].copy_from_slice(&h.to_be_bytes());
    ihdr[8] = 8;
    ihdr[9] = 6;
    push_chunk(&mut out, b"IHDR", &ihdr);

    for &(key, val) in text {
        if key.is_empty() || key.len() > 79 || !key.bytes().all(|b| (0x20..=0x7e).contains(&b)) {
            return Err(format!("PNG의 글 덩이({})를 쓸 수 없습니다", key));
        }
        let val_bytes = string_to_latin1(val).map_err(|_| format!("PNG의 글 덩이({})를 쓸 수 없습니다", key))?;
        let mut chunk_data = Vec::with_capacity(key.len() + 1 + val_bytes.len());
        chunk_data.extend_from_slice(key.as_bytes());
        chunk_data.push(0);
        chunk_data.extend_from_slice(&val_bytes);
        push_chunk(&mut out, b"tEXt", &chunk_data);
    }

    push_chunk(&mut out, b"IDAT", &idat);
    push_chunk(&mut out, b"IEND", &[]);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_rgba_and_sofia_dot_text() {
        let rgba = vec![
            255, 0, 0, 255, 0, 255, 0, 128,
            0, 0, 255, 0, 10, 20, 30, 255,
        ];
        let encoded = encode_png(2, 2, &rgba, &[("sofia-dot", r#"{"fw":1,"fh":1}"#)], 6).unwrap();
        let decoded = decode_png(&encoded).unwrap();
        assert_eq!(decoded.w, 2);
        assert_eq!(decoded.h, 2);
        assert_eq!(decoded.rgba, rgba);
        assert_eq!(decoded.text.get("sofia-dot").map(|s| s.as_str()), Some(r#"{"fw":1,"fh":1}"#));
    }

    #[test]
    fn detects_corrupted_crc() {
        let rgba = vec![1, 2, 3, 255];
        let mut encoded = encode_png(1, 1, &rgba, &[], 1).unwrap();
        let last = encoded.len() - 1;
        encoded[last] ^= 0xff;
        assert!(decode_png(&encoded).is_err());
    }

    #[test]
    fn sixteen_bit_rounds_not_truncates() {
        assert_eq!(to_u8_rounded(0x0080, 16), 0);
        assert_eq!(to_u8_rounded(0x0081, 16), 1);
        assert_eq!(to_u8_rounded(0xFFFF, 16), 255);
    }
}
