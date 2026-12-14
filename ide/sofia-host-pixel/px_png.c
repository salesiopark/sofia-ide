/* A small PNG reader (규격.md 6.6): the PNG chunks, zlib's inflate (RFC 1950, 1951), the row filters, and
   every color type and bit depth of PNG 1.2 (gray, RGB, palette, gray with alpha, RGBA; 1 to 16 bits),
   with tRNS. Interlaced (Adam7) files are refused with a message that says what to do. Written for this
   host after the RFCs (the decoder's shape follows the well-known small inflate of the zlib sources'
   contrib/puff: slow and simple, one bit at a time; pictures here are small).

   No OS calls: the bytes come in, RGBA goes out. Errors leave through a jmp_buf of this file, after the
   one buffer it owns is freed. */
#include <setjmp.h>
#include <stdlib.h>
#include <string.h>

#include "px_png.h"

static uint32_t be32(const uint8_t *p) {
    return ((uint32_t)p[0] << 24) | ((uint32_t)p[1] << 16) | ((uint32_t)p[2] << 8) | p[3];
}

typedef struct Inflate {
    const uint8_t *in;
    size_t inlen, inpos;
    uint32_t bitbuf;
    int bitcnt;
    uint8_t *out;
    size_t outlen, outpos;
    jmp_buf fail;
    const char *why;
} Inflate;

static void fail(Inflate *s, const char *why) {
    s->why = why;
    longjmp(s->fail, 1);
}

static int bits(Inflate *s, int need) {
    uint32_t v = s->bitbuf;
    while (s->bitcnt < need) {
        if (s->inpos == s->inlen)
            fail(s, "the file is damaged (the picture data ends too soon)");
        v |= (uint32_t)s->in[s->inpos++] << s->bitcnt;
        s->bitcnt += 8;
    }
    s->bitbuf = v >> need;
    s->bitcnt -= need;
    return (int)(v & ((1u << need) - 1));
}

static void put(Inflate *s, uint8_t b) {
    if (s->outpos == s->outlen)
        fail(s, "the file is damaged (more picture data than its size)");
    s->out[s->outpos++] = b;
}

/* a canonical Huffman code: how many codes of each length, then the symbols in code order */
typedef struct Huff {
    short count[16];
    short symbol[320];
} Huff;

/* 0: complete or incomplete (unused codes fail when read), -1: over-subscribed */
static int build(Huff *h, const short *len, int n) {
    short offs[16];
    int k, left = 1;
    memset(h->count, 0, sizeof h->count);
    for (k = 0; k < n; k++)
        h->count[len[k]]++;
    if (h->count[0] == n)
        return 0;
    for (k = 1; k < 16; k++) {
        left <<= 1;
        left -= h->count[k];
        if (left < 0)
            return -1;
    }
    offs[1] = 0;
    for (k = 1; k < 15; k++)
        offs[k + 1] = (short)(offs[k] + h->count[k]);
    for (k = 0; k < n; k++)
        if (len[k] != 0)
            h->symbol[offs[len[k]]++] = (short)k;
    return 0;
}

static int decode(Inflate *s, const Huff *h) {
    int code = 0, first = 0, index = 0, len;
    for (len = 1; len < 16; len++) {
        int count;
        code |= bits(s, 1);
        count = h->count[len];
        if (code - count < first)
            return h->symbol[index + (code - first)];
        index += count;
        first += count;
        first <<= 1;
        code <<= 1;
    }
    fail(s, "the file is damaged (a bad code in the picture data)");
    return 0;
}

static const short LBASE[29] = {3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99,
                                115, 131, 163, 195, 227, 258};
static const short LEXT[29] = {0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0};
static const short DBASE[30] = {1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025,
                                1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577};
static const short DEXT[30] = {0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12,
                               12, 13, 13};

static void codes(Inflate *s, const Huff *lit, const Huff *dist) {
    for (;;) {
        int sym = decode(s, lit);
        if (sym < 256)
            put(s, (uint8_t)sym);
        else if (sym == 256)
            return;
        else {
            int len, d;
            size_t back;
            sym -= 257;
            if (sym >= 29)
                fail(s, "the file is damaged (a bad length in the picture data)");
            len = LBASE[sym] + bits(s, LEXT[sym]);
            d = decode(s, dist);
            if (d >= 30)
                fail(s, "the file is damaged (a bad distance in the picture data)");
            back = (size_t)DBASE[d] + (size_t)bits(s, DEXT[d]);
            if (back > s->outpos)
                fail(s, "the file is damaged (a distance too far back)");
            while (len-- > 0)
                put(s, s->out[s->outpos - back]);
        }
    }
}

static void stored(Inflate *s) {
    size_t len;
    s->bitbuf = 0;                              /* to the next byte */
    s->bitcnt = 0;
    if (s->inpos + 4 > s->inlen)
        fail(s, "the file is damaged (the picture data ends too soon)");
    len = s->in[s->inpos] | ((size_t)s->in[s->inpos + 1] << 8);
    if ((s->in[s->inpos + 2] | (s->in[s->inpos + 3] << 8)) != (int)(~len & 0xFFFF))
        fail(s, "the file is damaged (a bad stored block)");
    s->inpos += 4;
    if (s->inpos + len > s->inlen)
        fail(s, "the file is damaged (the picture data ends too soon)");
    while (len-- > 0)
        put(s, s->in[s->inpos++]);
}

static void fixed(Inflate *s) {
    static Huff lit, dist;
    static int ready;
    if (!ready) {                               /* (the same tables every time: made once) */
        short len[288];
        int k;
        for (k = 0; k < 144; k++)
            len[k] = 8;
        for (; k < 256; k++)
            len[k] = 9;
        for (; k < 280; k++)
            len[k] = 7;
        for (; k < 288; k++)
            len[k] = 8;
        build(&lit, len, 288);
        for (k = 0; k < 30; k++)
            len[k] = 5;
        build(&dist, len, 30);
        ready = 1;
    }
    codes(s, &lit, &dist);
}

static void dynamic(Inflate *s) {
    static const short ORDER[19] = {16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15};
    short len[320];
    Huff lencode, lit, dist;
    int nlen = bits(s, 5) + 257, ndist = bits(s, 5) + 1, ncode = bits(s, 4) + 4, k;
    if (nlen > 286 || ndist > 30)
        fail(s, "the file is damaged (bad code counts)");
    for (k = 0; k < 19; k++)
        len[ORDER[k]] = (short)(k < ncode ? bits(s, 3) : 0);
    if (build(&lencode, len, 19) != 0)
        fail(s, "the file is damaged (bad code lengths)");
    for (k = 0; k < nlen + ndist;) {
        int sym = decode(s, &lencode), rep;
        short v = 0;
        if (sym < 16) {
            len[k++] = (short)sym;
            continue;
        }
        if (sym == 16) {
            if (k == 0)
                fail(s, "the file is damaged (a repeat with nothing before)");
            v = len[k - 1];
            rep = 3 + bits(s, 2);
        } else if (sym == 17)
            rep = 3 + bits(s, 3);
        else
            rep = 11 + bits(s, 7);
        if (k + rep > nlen + ndist)
            fail(s, "the file is damaged (too many code lengths)");
        while (rep-- > 0)
            len[k++] = v;
    }
    if (len[256] == 0)
        fail(s, "the file is damaged (no end code)");
    if (build(&lit, len, nlen) != 0 || build(&dist, len + nlen, ndist) != 0)
        fail(s, "the file is damaged (bad code lengths)");
    codes(s, &lit, &dist);
}

static void inflate(Inflate *s) {
    int last;
    do {
        int type;
        last = bits(s, 1);
        type = bits(s, 2);
        if (type == 0)
            stored(s);
        else if (type == 1)
            fixed(s);
        else if (type == 2)
            dynamic(s);
        else
            fail(s, "the file is damaged (a bad block type)");
    } while (!last);
}

/* ---------------------------------------------------------------- the PNG */

static uint32_t crc_of(const uint8_t *p, size_t n) {
    static uint32_t table[256];
    uint32_t c = 0xFFFFFFFFu;
    size_t i;
    if (table[1] == 0) {
        uint32_t k, j;
        for (k = 0; k < 256; k++) {
            uint32_t v = k;
            for (j = 0; j < 8; j++)
                v = v & 1 ? 0xEDB88320u ^ (v >> 1) : v >> 1;
            table[k] = v;
        }
    }
    for (i = 0; i < n; i++)
        c = table[(c ^ p[i]) & 0xFF] ^ (c >> 8);
    return c ^ 0xFFFFFFFFu;
}

static int paeth(int a, int b, int c) {
    int p = a + b - c, pa = abs(p - a), pb = abs(p - b), pc = abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/* the zlib stream in (a 2-byte head already skipped) into exactly need bytes; NULL or why not. The only
   setjmp of this file: nothing here is changed between it and the longjmp but the Inflate */
static const char *unzip(const uint8_t *in, size_t n, uint8_t *out, size_t need) {
    Inflate s;
    uint32_t a = 1, b = 0;
    size_t k;
    memset(&s, 0, sizeof s);
    s.in = in;
    s.inlen = n;
    s.out = out;
    s.outlen = need;
    if (setjmp(s.fail) != 0)
        return s.why;
    inflate(&s);
    if (s.outpos != need)
        return "the file is damaged (less picture data than its size)";
    for (k = 0; k < need; ) {                   /* the Adler-32 of the data, after the deflate stream */
        size_t end = need - k > 5552 ? k + 5552 : need;
        for (; k < end; k++) {
            a += out[k];
            b += a;
        }
        a %= 65521;
        b %= 65521;
    }
    if (s.inpos + 4 > s.inlen || be32(s.in + s.inpos) != ((b << 16) | a))
        return "the file is damaged (a bad checksum)";
    return NULL;
}

const char *px_png_decode(const uint8_t *data, size_t n, uint8_t **out, int *w, int *h) {
    static const uint8_t SIG[8] = {137, 80, 78, 71, 13, 10, 26, 10};
    const char *why;
    uint8_t *raw = NULL, *rgba = NULL, *idat = NULL;
    uint8_t pal[256][4];
    size_t pos = 8, nidat = 0, rowbytes, need, k;
    uint32_t width = 0, height = 0;
    int depth = 0, type = -1, channels = 0, npal = 0, have_end = 0, y, bpp;
    int trns = 0, tgray = 0, tr = 0, tg = 0, tb = 0;
    *out = NULL;
    if (n < 8 || memcmp(data, SIG, 8) != 0)
        return "it is not a PNG file";
    memset(pal, 255, sizeof pal);
    /* the chunks: IHDR first; IDAT may come in pieces, which are joined */
    while (pos + 12 <= n) {
        uint32_t len = be32(data + pos);
        const uint8_t *t = data + pos + 4, *d = t + 4;
        if (len > n - pos - 12) {            /* (a damaged chunk after IDAT pieces: they are let go) */
            free(idat);
            return "the file is damaged (a chunk runs past the end)";
        }
        if (crc_of(t, (size_t)len + 4) != be32(d + len)) {
            free(idat);
            return "the file is damaged (a chunk's CRC is wrong)";
        }
        if (memcmp(t, "IHDR", 4) == 0) {
            if (len != 13) {
                free(idat);
                return "the file is damaged (a bad IHDR)";
            }
            width = be32(d);
            height = be32(d + 4);
            depth = d[8];
            type = d[9];
            if (d[10] != 0 || d[11] != 0) {
                free(idat);
                return "the file is damaged (an unknown compression or filter method)";
            }
            if (d[12] == 1) {
                free(idat);
                return "interlaced PNG is not supported; save it without interlacing";
            }
            if (d[12] != 0) {
                free(idat);
                return "the file is damaged (an unknown interlace method)";
            }
            channels = type == 0 ? 1 : type == 2 ? 3 : type == 3 ? 1 : type == 4 ? 2 : type == 6 ? 4 : 0;
            if (channels == 0 || !(depth == 1 || depth == 2 || depth == 4 || depth == 8 || depth == 16)
                || (type == 3 && depth == 16) || ((type == 2 || type == 4 || type == 6) && depth < 8)) {
                free(idat);
                return "the file is damaged (a bad color type or bit depth)";
            }
            if (width < 1 || height < 1) {
                free(idat);
                return "the file is damaged (a size of 0)";
            }
            if (width > PX_PNG_MAX || height > PX_PNG_MAX) {
                free(idat);
                return "it is larger than 2048 x 2048 points";
            }
        } else if (type < 0) {
            free(idat);
            return "the file is damaged (no IHDR first)";
        } else if (memcmp(t, "PLTE", 4) == 0) {
            if (len % 3 != 0 || len / 3 > 256 || len == 0) {
                free(idat);
                return "the file is damaged (a bad palette)";
            }
            npal = (int)(len / 3);
            for (k = 0; k < (size_t)npal; k++) {
                pal[k][0] = d[k * 3];
                pal[k][1] = d[k * 3 + 1];
                pal[k][2] = d[k * 3 + 2];
            }
        } else if (memcmp(t, "tRNS", 4) == 0) {
            trns = 1;
            if (type == 3)
                for (k = 0; k < len && k < 256; k++)
                    pal[k][3] = d[k];
            else if (type == 0 && len >= 2)
                tgray = ((d[0] << 8) | d[1]) & ((1 << depth) - 1);
            else if (type == 2 && len >= 6) {
                int mask = (1 << depth) - 1;
                tr = ((d[0] << 8) | d[1]) & mask;
                tg = ((d[2] << 8) | d[3]) & mask;
                tb = ((d[4] << 8) | d[5]) & mask;
            } else
                trns = 0;
        } else if (memcmp(t, "IDAT", 4) == 0) {
            uint8_t *more = (uint8_t *)realloc(idat, nidat + len + 1);
            if (more == NULL) {
                free(idat);
                return "not enough memory";
            }
            idat = more;
            memcpy(idat + nidat, d, len);
            nidat += len;
        } else if (memcmp(t, "IEND", 4) == 0) {
            have_end = 1;
            break;
        } else if (!(t[0] & 0x20)) {            /* an unknown chunk the reader must understand */
            free(idat);
            return "the file is damaged (an unknown critical chunk)";
        }
        pos += (size_t)len + 12;
    }
    if (type < 0 || !have_end || nidat < 2) {
        free(idat);
        return "the file is damaged (it ends too soon)";
    }
    if (type == 3 && npal == 0) {
        free(idat);
        return "the file is damaged (no palette)";
    }
    /* zlib: a 2-byte head, the deflate stream, the Adler-32 */
    if ((idat[0] & 0x0F) != 8 || ((idat[0] << 8) | idat[1]) % 31 != 0 || (idat[1] & 0x20)) {
        free(idat);
        return "the file is damaged (a bad zlib header)";
    }
    rowbytes = ((size_t)width * (size_t)channels * (size_t)depth + 7) / 8;
    need = (size_t)height * (rowbytes + 1);
    raw = (uint8_t *)malloc(need);
    rgba = (uint8_t *)malloc((size_t)width * (size_t)height * 4);
    if (raw == NULL || rgba == NULL) {
        free(idat);
        free(raw);
        free(rgba);
        return "not enough memory";
    }
    why = unzip(idat + 2, nidat - 2, raw, need);
    free(idat);
    idat = NULL;
    if (why != NULL) {
        free(raw);
        free(rgba);
        return why;
    }
    /* the row filters, in place: each row's first byte is its filter */
    bpp = (channels * depth + 7) / 8;
    for (y = 0; y < (int)height; y++) {
        uint8_t *row = raw + (size_t)y * (rowbytes + 1), *cur = row + 1;
        const uint8_t *up = y > 0 ? cur - (rowbytes + 1) : NULL;
        int f = row[0];
        for (k = 0; k < rowbytes; k++) {
            int a = k >= (size_t)bpp ? cur[k - (size_t)bpp] : 0, b = up != NULL ? up[k] : 0;
            int c = up != NULL && k >= (size_t)bpp ? up[k - (size_t)bpp] : 0;
            int v = cur[k];
            if (f == 1)
                v += a;
            else if (f == 2)
                v += b;
            else if (f == 3)
                v += (a + b) / 2;
            else if (f == 4)
                v += paeth(a, b, c);
            else if (f != 0) {
                free(raw);
                free(rgba);
                return "the file is damaged (a bad row filter)";
            }
            cur[k] = (uint8_t)v;
        }
    }
    /* the points as RGBA */
    if (type == 6 && depth == 8) {
        for (y = 0; y < (int)height; y++)
            memcpy(rgba + (size_t)y * width * 4, raw + (size_t)y * (rowbytes + 1) + 1, (size_t)width * 4);
    } else if (type == 2 && depth == 8) {
        for (y = 0; y < (int)height; y++) {
            const uint8_t *cur = raw + (size_t)y * (rowbytes + 1) + 1;
            uint8_t *o = rgba + (size_t)y * width * 4;
            uint32_t x;
            for (x = 0; x < width; x++) {
                int r = cur[x * 3], g = cur[x * 3 + 1], b = cur[x * 3 + 2];
                o[x * 4] = (uint8_t)r;
                o[x * 4 + 1] = (uint8_t)g;
                o[x * 4 + 2] = (uint8_t)b;
                o[x * 4 + 3] = (uint8_t)(trns && r == tr && g == tg && b == tb ? 0 : 255);
            }
        }
    } else {
        for (y = 0; y < (int)height; y++) {
            const uint8_t *cur = raw + (size_t)y * (rowbytes + 1) + 1;
            uint32_t x;
            for (x = 0; x < width; x++) {
                uint8_t *o = rgba + ((size_t)y * width + x) * 4;
                int samp[4], ch;
                for (ch = 0; ch < channels; ch++) {
                    size_t bitpos = ((size_t)x * (size_t)channels + (size_t)ch) * (size_t)depth;
                    if (depth == 16)
                        samp[ch] = (cur[bitpos / 8] << 8) | cur[bitpos / 8 + 1];
                    else if (depth == 8)
                        samp[ch] = cur[bitpos / 8];
                    else
                        samp[ch] = (cur[bitpos / 8] >> (8 - depth - (int)(bitpos % 8))) & ((1 << depth) - 1);
                }
                if (type == 3) {
                    if (samp[0] >= npal) {
                        free(raw);
                        free(rgba);
                        return "the file is damaged (a color past the palette)";
                    }
                    memcpy(o, pal[samp[0]], 4);
                    continue;
                }
                {
                    int maxv = (1 << depth) - 1, alpha = 255, r, g, b;
                    int r16 = samp[0], g16 = type >= 2 && type != 4 ? samp[1] : samp[0];
                    int b16 = type >= 2 && type != 4 ? samp[2] : samp[0];
                    r = r16 * 255 / maxv;
                    g = g16 * 255 / maxv;
                    b = b16 * 255 / maxv;
                    if (type == 4)
                        alpha = samp[1] * 255 / maxv;
                    else if (type == 6)
                        alpha = samp[3] * 255 / maxv;
                    else if (trns && type == 0 && samp[0] == tgray)
                        alpha = 0;
                    else if (trns && type == 2 && samp[0] == tr && samp[1] == tg && samp[2] == tb)
                        alpha = 0;
                    o[0] = (uint8_t)r;
                    o[1] = (uint8_t)g;
                    o[2] = (uint8_t)b;
                    o[3] = (uint8_t)alpha;
                }
            }
        }
    }
    free(raw);
    *out = rgba;
    *w = (int)width;
    *h = (int)height;
    return NULL;
}
