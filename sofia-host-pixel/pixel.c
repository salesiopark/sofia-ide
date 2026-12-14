/* pixel: a host for small pixel games (hosts/pixel/규격.md). Uses only the public API (sofia.h).

       pixel [--size WxH] [--scale N] [--fps N] [--title T] [--background RRGGBB] [--root DIR] FILE.sfc
       pixel --headless [--size WxH] [--fps N] [--background RRGGBB] [--frames N] [--buttons B1,B2,...]
             [--keys K1,K2,...] [--mouse M1,M2,...] [--touch T1,T2,...] [--shot FILE.png] [--frame-hashes] [--overlay] [--audio-out FILE.wav] FILE.sfc
       pixel --hostlist OUT                     the registration list file the compiler reads

   Window mode: an SDL3 window, resizable; the picture is letterboxed (규격.md 2.1). Esc or closing the
   window quits. print goes to stdout as it happens; a run-time error goes to stderr and is also shown on
   the last frame until a key is pressed.
   Headless: no window and no waiting; after the last frame "--- frame N, WxH, crc32 XXXXXXXX ---".
   --buttons gives the buttons frame by frame: "left+a" (several), "" (none); --keys, --mouse and --touch the
   keys, the mouse and the fingers (script_input). --audio-out writes the sound the
   frames made (pixel.Sound, 규격.md 7.2): each frame's 1 / FPS seconds of it, mixed after the frame.
   --root DIR: the folder pixel.Image and pixel.Sound read from (the working folder without it). */
#include <errno.h>
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifdef _WIN32                           /* before sofia.h: a Windows header has an enum member SF_ERROR */
#include <fcntl.h>
#include <io.h>
#include <windows.h>
#include <shellapi.h>
#endif

#include "px_core.h"
#include "px_light.h"
#include "px_window.h"


/* ---------------------------------------------------------------- UTF-8 arguments and file names */

#ifdef _WIN32
static wchar_t *widen(const char *s) {
    int n = MultiByteToWideChar(CP_UTF8, 0, s, -1, NULL, 0);
    wchar_t *w = n > 0 ? (wchar_t *)malloc((size_t)n * sizeof(wchar_t)) : NULL;
    if (w != NULL && MultiByteToWideChar(CP_UTF8, 0, s, -1, w, n) <= 0) {
        free(w);
        w = NULL;
    }
    return w;
}

static FILE *open_file(const char *path, const char *mode) {
    wchar_t *wp = widen(path), *wm = widen(mode);
    FILE *f = wp != NULL && wm != NULL ? _wfopen(wp, wm) : NULL;
    free(wp);
    free(wm);
    return f;
}

static char **utf8_args(int *argc) {
    int n = 0, i;
    wchar_t **w = CommandLineToArgvW(GetCommandLineW(), &n);
    char **out = w != NULL ? (char **)calloc((size_t)n + 1, sizeof(char *)) : NULL;
    for (i = 0; out != NULL && i < n; i++) {
        int len = WideCharToMultiByte(CP_UTF8, 0, w[i], -1, NULL, 0, NULL, NULL);
        out[i] = (char *)malloc(len > 0 ? (size_t)len : 1);
        if (out[i] == NULL || len <= 0 || WideCharToMultiByte(CP_UTF8, 0, w[i], -1, out[i], len, NULL, NULL) <= 0)
            return NULL;
    }
    if (out != NULL)
        *argc = n;
    return out;
}
#else
static FILE *open_file(const char *path, const char *mode) { return fopen(path, mode); }
#endif

static void write_print(void *ud, const char *s, size_t n) {
    (void)ud;
    fwrite(s, 1, n, stdout);
    fflush(stdout);                             /* the editor's output panel shows it at once */
}

static void write_file(void *ud, const char *s, size_t n) { fwrite(s, 1, n, (FILE *)ud); }

static unsigned char *read_file(const char *path, size_t *size) {
    FILE *f = open_file(path, "rb");
    unsigned char *data = NULL;
    long n;
    if (f == NULL)
        return NULL;
    if (fseek(f, 0, SEEK_END) == 0 && (n = ftell(f)) >= 0 && fseek(f, 0, SEEK_SET) == 0 &&
        (data = (unsigned char *)malloc((size_t)n + 1)) != NULL && fread(data, 1, (size_t)n, f) == (size_t)n)
        *size = (size_t)n;
    else {
        free(data);
        data = NULL;
    }
    fclose(f);
    return data;
}

/* ---------------------------------------------------------------- options */

/* the run's settings: from the command line (parse_args) or another front end (a phone's app fills them) */
static struct {
    int w, h, fps, scale, headless, hashes, overlay;
    long frames;                        /* 0: until px.quit(), Esc or the window is closed */
    const char *title;
    const char *program;                /* the .sfc file */
    const char *root;                   /* the resource root (--root): pixel.Image and pixel.Sound read their
                                           paths from it; NULL: the working folder */
    const char *hostlist;               /* --hostlist: only write the registration list */
    const char *buttons, *keys, *mouse, *touch;     /* the headless input scripts */
    const char *shot, *audio_out;
    uint32_t background;                /* config.sf BACKGROUND */
} cfg = {640, 480, 60, 0, 0, 0, 0, 0, "Sofia pixel", NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 0x000000};

/* The resources (규격.md 1장): pixel.Image and pixel.Sound read a whole file of the program's through
   px.read_resource, a path from the resource root (cfg.root, --root; the working folder without it). Only
   reading: what the program writes (the file module) and the tools' files (--shot, --audio-out, --hostlist)
   do not go through it. On a phone the root is the app's bundle (SDL_LoadFile reads in it), apart from
   where the program may write. */
static int read_resource(const char *path, size_t limit, unsigned char **bytes, size_t *n) {
    char *full = NULL;
    FILE *f;
    unsigned char *b = NULL;
    size_t cap = 0, got;
    int e;
    *bytes = NULL;
    *n = 0;
    if (cfg.root != NULL && cfg.root[0] != 0) {                 /* (path is relative: sf_path) */
        size_t a = strlen(cfg.root), p = strlen(path);
        full = (char *)malloc(a + p + 2);
        if (full == NULL)
            return PX_RES_NOMEM;
        memcpy(full, cfg.root, a);
        full[a] = '/';
        memcpy(full + a + 1, path, p + 1);
    }
    errno = 0;
    f = open_file(full != NULL ? full : path, "rb");
    e = errno;
    free(full);
    if (f == NULL)
        return e == ENOENT ? PX_RES_NOFILE : e == EACCES || e == EPERM ? PX_RES_DENIED : PX_RES_REFUSED;
    for (;;) {                                  /* the whole file */
        if (*n == cap) {
            size_t next;
            unsigned char *more;
            if (cap >= limit) {
                /* BUG-10: exact limit-byte files are valid; probe 1 extra byte before returning TOOBIG */
                int extra = fgetc(f);
                if (extra == EOF)
                    break;
                fclose(f);
                free(b);
                *n = 0;
                return PX_RES_TOOBIG;
            }
            next = cap ? cap * 2 : 65536;
            if (next > limit || next < cap)
                next = limit;
            more = (unsigned char *)realloc(b, next);
            if (more == NULL) {
                fclose(f);
                free(b);
                *n = 0;
                return PX_RES_NOMEM;
            }
            b = more;
            cap = next;
        }
        got = fread(b + *n, 1, cap - *n, f);
        *n += got;
        if (got == 0)
            break;
    }
    if (ferror(f)) {
        fclose(f);
        free(b);
        *n = 0;
        return PX_RES_REFUSED;
    }
    fclose(f);
    *bytes = b;
    return PX_RES_OK;
}

static int parse_size(const char *s) {
    char *end;
    long w = strtol(s, &end, 10), h;
    if (*end != 'x' && *end != 'X')
        return 0;
    h = strtol(end + 1, &end, 10);
    if (*end != 0 || w < PX_MINSIZE || w > PX_MAXSIZE || h < PX_MINSIZE || h > PX_MAXSIZE)
        return 0;
    cfg.w = (int)w;
    cfg.h = (int)h;
    return 1;
}

static int parse_background(const char *s) {
    char *end;
    unsigned long v = strtoul(s, &end, 16);
    if (end - s != 6 || *end != 0)
        return 0;
    cfg.background = (uint32_t)v;
    return 1;
}

#define PX_MAX_SCALE 16

static int parse_long(const char *s, long lo, long hi, long *out) {
    /* BUG-08: strict base-10 integer parser (no trailing garbage, no overflow, exact range) */
    char *end;
    long v;
    if (s == NULL || s[0] == 0 || !(s[0] == '-' || (s[0] >= '0' && s[0] <= '9')))
        return 0;
    errno = 0;
    v = strtol(s, &end, 10);
    if (errno != 0 || end == s || *end != 0 || v < lo || v > hi)
        return 0;
    *out = v;
    return 1;
}

typedef struct ScriptCursor {
    const char *base;
    const char *pos;
    long frame;
} ScriptCursor;

static ScriptCursor cur_buttons, cur_keys, cur_mouse, cur_touch;

/* OPT-02: O(N) sequential cursor lookup for frame f (frame 1 is the first); resets if f rewinds */
static const char *entry_cursor(ScriptCursor *cur, const char *script, long f, size_t *len) {
    const char *p;
    long k;
    *len = 0;
    if (script == NULL || f < 1)
        return "";
    if (cur != NULL && cur->base == script && cur->pos != NULL && f >= cur->frame) {
        p = cur->pos;
        k = cur->frame;
    } else {
        p = script;
        k = 1;
    }
    while (k < f && *p) {
        if (*p == ',')
            k++;
        p++;
    }
    if (cur != NULL) {
        cur->base = script;
        cur->pos = p;
        cur->frame = k;
    }
    if (k != f)
        return "";
    while (p[*len] && p[*len] != ',')
        (*len)++;
    return p;
}

/* the buttons of frame f from --buttons (frame 1 is the first entry) */
static void script_buttons(long f, int *down) {
    size_t len;
    const char *p = entry_cursor(&cur_buttons, cfg.buttons, f, &len);
    const char *end = p + len;
    memset(down, 0, PX_NBUTTONS * sizeof(int));
    while (p < end) {
        char name[16];
        size_t n = 0;
        int b;
        while (p < end && *p != '+') {
            if (n + 1 < sizeof name)
                name[n++] = *p;
            p++;
        }
        name[n] = 0;
        if (p < end && *p == '+')
            p++;
        b = px_button_index(name);
        if (b >= 0)
            down[b] = 1;
    }
}

/* --keys, --mouse, --touch (규격.md 4.1): what is held on each frame, as --buttons. Entries by commas, an
   entry's parts by '+':
     --keys "space,space+shift,,enter"          key names
     --mouse "120:80,120:80+left,left,,wheel=-1" X:Y (where the mouse goes; none: it stays), the buttons
                                                 held, wheel=N (this frame's turn), click (the left button
                                                 pressed and released since the frame before, where the
                                                 mouse goes; with left it is pressed again and held)
     --touch "1@100:200+2@380:200,1@105:200,"   N@X:Y, a finger held (N: the script's own number)
   The host compares each frame with the one before: what went down, moved, went up. */

typedef struct ScriptFrame {
    unsigned char key[PX_NKEYS];
    int has_xy, x, y, button[PX_NMOUSE], click;
    double wheel;
    int nf, fx[PX_TOUCHES], fy[PX_TOUCHES];
    long fnum[PX_TOUCHES];
} ScriptFrame;

static ScriptFrame script_before;

static int whole_number(const char *s, const char **end, long *v) {
    /* an integer, perhaps negative, from -100000 to 100000 */
    char *e;
    if (!(*s == '-' || (*s >= '0' && *s <= '9')))
        return 0;
    *v = strtol(s, &e, 10);
    *end = e;
    return e != s && *v >= -100000 && *v <= 100000;
}

static int point(const char *s, int *x, int *y) {
    /* X:Y and nothing after it */
    long a, b;
    const char *e;
    if (!whole_number(s, &e, &a) || *e != ':' || !whole_number(e + 1, &e, &b) || *e != 0)
        return 0;
    *x = (int)a;
    *y = (int)b;
    return 1;
}

/* one entry of script which (0 keys, 1 mouse, 2 touch) into fr; 0 and the part in bad when it is wrong */
static int parse_entry(int which, const char *p, size_t n, ScriptFrame *fr, char *bad, size_t badn) {
    const char *end = p + n;
    while (p < end) {
        char tok[64];
        size_t k = 0;
        int ok = 0;
        while (p < end && *p != '+') {
            if (k + 1 < sizeof tok)
                tok[k++] = *p;
            p++;
        }
        tok[k] = 0;
        if (p < end)
            p++;                                /* the '+' */
        if (which == 0) {
            int key = px_key_index(tok);
            if ((ok = key >= 0))
                fr->key[key] = 1;
        } else if (which == 1) {
            int b = px_mouse_index(tok);
            if (b >= 0) {
                fr->button[b] = 1;
                ok = 1;
            } else if (strcmp(tok, "click") == 0)
                ok = fr->click = 1;
            else if (strncmp(tok, "wheel=", 6) == 0) {
                char *e;
                double v = strtod(tok + 6, &e);
                if ((ok = e != tok + 6 && *e == 0 && isfinite(v)))
                    fr->wheel += v;
            } else
                ok = fr->has_xy = point(tok, &fr->x, &fr->y);
        } else {
            long num;
            const char *e;
            int x, y, i;
            if (whole_number(tok, &e, &num) && num >= 1 && *e == '@' && point(e + 1, &x, &y) && fr->nf < PX_TOUCHES) {
                ok = 1;
                for (i = 0; i < fr->nf; i++)
                    if (fr->fnum[i] == num)
                        ok = 0;                 /* the same finger twice */
                if (ok) {
                    fr->fnum[fr->nf] = num;
                    fr->fx[fr->nf] = x;
                    fr->fy[fr->nf++] = y;
                }
            }
        }
        if (!ok) {
            snprintf(bad, badn, "%s", tok);
            return 0;
        }
        if (p == end && end[-1] == '+') {       /* a '+' at the end: an empty part */
            bad[0] = 0;
            return 0;
        }
    }
    return 1;
}

static int check_script(const char *opt, int which, const char *script) {
    /* every entry, before the first frame; 0 (and a message) when one is wrong */
    static const char *const WHAT[] = {"a key name", "X:Y, left, right, middle, click or wheel=N",
                                       "N@X:Y (N from 1, each finger once, at most 10)"};
    long f;
    size_t n = 1;
    const char *s;
    if (script == NULL)
        return 1;
    for (s = script; *s; s++)
        n += *s == ',';
    ScriptCursor cur = {NULL, NULL, 0};
    for (f = 1; f <= (long)n; f++) {
        ScriptFrame fr;
        char bad[64];
        size_t len;
        const char *p = entry_cursor(&cur, script, f, &len);
        memset(&fr, 0, sizeof fr);
        if (!parse_entry(which, p, len, &fr, bad, sizeof bad)) {
            fprintf(stderr, "pixel: %s: frame %ld: '%s' is not %s\n", opt, f, bad, WHAT[which]);
            return 0;
        }
    }
    return 1;
}

static void script_input(long f) {
    /* frame f's keys, mouse and touch from the scripts: what changed since the frame before */
    ScriptFrame fr, *b = &script_before;
    char bad[64];
    size_t n;
    const char *p;
    int k, i;
    memset(&fr, 0, sizeof fr);
    p = entry_cursor(&cur_keys, cfg.keys, f, &n);
    parse_entry(0, p, n, &fr, bad, sizeof bad);
    p = entry_cursor(&cur_mouse, cfg.mouse, f, &n);
    parse_entry(1, p, n, &fr, bad, sizeof bad);
    p = entry_cursor(&cur_touch, cfg.touch, f, &n);
    parse_entry(2, p, n, &fr, bad, sizeof bad);
    for (k = 0; k < PX_NKEYS; k++)
        if (fr.key[k] != b->key[k])
            px_key_event(k, fr.key[k]);
    if (fr.has_xy)
        px_mouse_move(fr.x, fr.y);
    if (fr.click) {                             /* down and up (held: up first), then the entry's buttons */
        if (b->button[PX_MOUSE_LEFT])
            px_mouse_event(PX_MOUSE_LEFT, 0);
        px_mouse_event(PX_MOUSE_LEFT, 1);
        px_mouse_event(PX_MOUSE_LEFT, 0);
        b->button[PX_MOUSE_LEFT] = 0;
    }
    for (k = 0; k < PX_NMOUSE; k++)
        if (fr.button[k] != b->button[k])
            px_mouse_event(k, fr.button[k]);
    px_wheel_event(fr.wheel);
    for (i = 0; i < b->nf; i++) {               /* lifted, moved, then the new fingers in the script's order */
        int still = 0;
        for (k = 0; k < fr.nf; k++)
            still |= fr.fnum[k] == b->fnum[i];
        if (!still)
            px_finger_event(0, (uint64_t)b->fnum[i], PX_END, b->fx[i], b->fy[i]);
    }
    for (k = 0; k < 2; k++)
        for (i = 0; i < fr.nf; i++) {
            int was = 0, j;
            for (j = 0; j < b->nf; j++)
                was |= b->fnum[j] == fr.fnum[i];
            if (was == (k == 0))
                px_finger_event(0, (uint64_t)fr.fnum[i], k == 0 ? PX_MOVE : PX_BEGIN, fr.fx[i], fr.fy[i]);
        }
    *b = fr;
}

static int usage(void) {
    fputs("usage: pixel [--headless] [--size WxH] [--scale N] [--fps N] [--title T] [--background RRGGBB]\n"
          "             [--frames N] [--buttons B,...] [--keys K,...] [--mouse M,...] [--touch T,...]\n"
          "             [--shot FILE.png] [--frame-hashes] [--overlay] [--audio-out FILE.wav] [--root DIR] FILE.sfc\n"
          "       pixel --hostlist OUT\n", stderr);
    return 2;
}

/* ---------------------------------------------------------------- frames */

static uint32_t *rgb;
static const char *errmsg = NULL;       /* a run-time error, kept to show on the frame */
static size_t errlen = 0;
static char *errcopy = NULL;

static int env_on(const char *name) {
    /* an environment switch: set, and not "" or "0" */
    const char *e = getenv(name);
    return e != NULL && e[0] != 0 && e[0] != '0';
}

static void report(const char *msg, size_t len) {
    fwrite(msg, 1, len, stderr);
    fputc('\n', stderr);
    fflush(stderr);
    free(errcopy);
    errcopy = (char *)malloc(len + 1);
    if (errcopy != NULL) {
        memcpy(errcopy, msg, len);
        errcopy[len] = 0;
        errmsg = errcopy;
        errlen = len;
    }
}

static void make_rgb(sf_State *S, int with_error) {
    /* the frame: the objects, the status layer when it is shown (` key, --overlay), the error text */
    uint64_t t0 = cfg.headless ? 0 : pxw_now();
    px_compose(rgb);
    if (!cfg.headless)
        px.draw_ms = (double)(pxw_now() - t0) / 1e6;
    if (px.overlay)
        px_overlay(S, rgb);
    if (with_error && errmsg != NULL) {                       /* the error over the frame's bottom rows, white on black */
        int lines = px_rgb_text(NULL, cfg.w, cfg.h, 1, 0, cfg.w - 1, errmsg, errlen, 0);
        int x, y = cfg.h - lines * PX_FONT_H - 2;
        if (y < 0)
            y = 0;
        for (; y < cfg.h; y++)
            for (x = 0; x < cfg.w; x++)
                rgb[(size_t)y * (size_t)cfg.w + (size_t)x] = 0x000000;
        px_rgb_text(rgb, cfg.w, cfg.h, 1, cfg.h - lines * PX_FONT_H - 1 < 0 ? 0 : cfg.h - lines * PX_FONT_H - 1,
                    cfg.w - 1, errmsg, errlen, 0xffffff);
    }
}

/* OPT-05: --audio-out streaming WAV writer (16-bit stereo at PX_AUDIO_RATE, constant O(1) memory).
   Reserves the 44-byte WAV header on open, streams PCM frames as mixed, and patches sizes on close.
   (If the process terminates abnormally before close, the reserved header keeps size 0.) */
static FILE *audio_fp = NULL;
static int audio_err = 0;
static uint64_t nsound = 0;             /* stereo PCM frames written */
static uint64_t mixed = 0;              /* frames mixed so far */

static void make_wav_header(unsigned char h[44], uint32_t data_bytes) {
    uint32_t v[4];
    size_t k;
    v[0] = 36u + data_bytes;
    v[1] = 16u;
    v[2] = (uint32_t)PX_AUDIO_RATE * 4u;
    v[3] = data_bytes;
    memcpy(h, "RIFF\0\0\0\0WAVEfmt \0\0\0\0\1\0\2\0\0\0\0\0\0\0\0\0\4\0\x10\0data\0\0\0\0", 44);
    for (k = 0; k < 4; k++) {
        h[4 + k] = (unsigned char)(v[0] >> (8 * k));
        h[16 + k] = (unsigned char)(v[1] >> (8 * k));
        h[24 + k] = (unsigned char)((uint32_t)PX_AUDIO_RATE >> (8 * k));
        h[28 + k] = (unsigned char)(v[2] >> (8 * k));
        h[40 + k] = (unsigned char)(v[3] >> (8 * k));
    }
}

static int open_sound(const char *path) {
    unsigned char h[44];
    audio_err = 0;
    nsound = 0;
    mixed = 0;
    audio_fp = open_file(path, "wb");
    if (audio_fp == NULL) {
        audio_err = 1;
        return 0;
    }
    make_wav_header(h, 0);
    if (fwrite(h, 1, 44, audio_fp) != 44) {
        fclose(audio_fp);
        audio_fp = NULL;
        audio_err = 1;
        return 0;
    }
    return 1;
}

static int mix_frame(void) {
    /* this frame's sound: frame f (px.time() f / FPS) is from f / FPS to (f + 1) / FPS seconds, so a sound
       played on frame f starts at f / FPS (the top level is frame 0) */
    uint64_t want = ((uint64_t)px.frame + 1) * PX_AUDIO_RATE / (uint64_t)cfg.fps;
    float buf[2 * 1024];
    unsigned char pcm[4 * 1024];
    if (audio_fp == NULL)
        return 0;
    while (mixed < want) {
        int n = want - mixed > 1024 ? 1024 : (int)(want - mixed), k;
        if (nsound + (uint64_t)n > (0xFFFFFFFFu - 36u) / 4u) {
            audio_err = 1;
            return 0;
        }
        px_sound_mix(buf, n);
        for (k = 0; k < n * 2; k++) {
            uint16_t s = (uint16_t)(int16_t)lrintf(buf[k] * 32767.0f);
            pcm[k * 2] = (unsigned char)(s & 0xFF);
            pcm[k * 2 + 1] = (unsigned char)(s >> 8);
        }
        if (fwrite(pcm, 4, (size_t)n, audio_fp) != (size_t)n) {
            audio_err = 1;
            return 0;
        }
        nsound += (uint64_t)n;
        mixed += (uint64_t)n;
    }
    return 1;
}

static int close_sound(void) {
    unsigned char h[44];
    int ok = !audio_err && audio_fp != NULL;
    if (audio_fp != NULL) {
        if (ok) {
            if (nsound > (0xFFFFFFFFu - 36u) / 4u)
                ok = 0;
            else {
                make_wav_header(h, (uint32_t)(nsound * 4u));
                ok = fseek(audio_fp, 0, SEEK_SET) == 0 && fwrite(h, 1, 44, audio_fp) == 44;
            }
        }
        if (fclose(audio_fp) != 0)
            ok = 0;
        audio_fp = NULL;
    }
    return ok;
}

static int call_ref(sf_State *S, int ref, int withdt) {
    int rc;
    sf_push(S, sf_getref(S, ref));
    if (withdt)
        sf_pushnum(S, 1.0 / cfg.fps);
    rc = sf_pcall(S, withdt ? 1 : 0);
    if (rc != SF_OK) {
        size_t len;
        const char *msg = sf_tostring(sf_at(S, -1), &len);
        report(msg != NULL ? msg : "error", msg != NULL ? len : 5);
    }
    sf_settop(S, 0);
    return rc == SF_OK;
}

/* ---------------------------------------------------------------- the run: start, one frame, end

   main is parse_args, app_init, app_frame until it gives 0, app_end. Another front end (a phone's app, SDL's
   main callbacks) fills cfg itself and calls the same three. */

static struct {
    sf_State *S;
    unsigned char *data;                /* the program (.sfc) */
    int failed, open, down[PX_NBUTTONS];
    uint64_t last_frame;
    double gap_ns;
    int rgb_valid, rgb_crc_valid;       /* OPT-04: reuse last rendered frame when clean */
    long rgb_frame;
    uint32_t rgb_crc;
} run = {NULL, NULL, 0, 1, {0}, 0, -1, 0, 0, -1, 0};

static int parse_args(int argc, char **argv) {
    /* the command line into cfg: -1, or the exit code (a wrong option) */
    int i;
    for (i = 1; i < argc; i++) {
        const char *a = argv[i];
        long v;
        if (strcmp(a, "--headless") == 0)
            cfg.headless = 1;
        else if (strcmp(a, "--frame-hashes") == 0)
            cfg.hashes = 1;
        else if (strcmp(a, "--overlay") == 0)
            cfg.overlay = 1;
        else if (strcmp(a, "--size") == 0 && i + 1 < argc) {
            if (!parse_size(argv[++i])) {
                fprintf(stderr, "pixel: --size takes WxH, each from %d to %d\n", PX_MINSIZE, PX_MAXSIZE);
                return 2;
            }
        } else if (strcmp(a, "--scale") == 0 && i + 1 < argc) {
            if (!parse_long(argv[++i], 1, PX_MAX_SCALE, &v)) {
                fprintf(stderr, "pixel: --scale must be an integer from 1 to %d\n", PX_MAX_SCALE);
                return 2;
            }
            cfg.scale = (int)v;
        } else if (strcmp(a, "--fps") == 0 && i + 1 < argc) {
            if (!parse_long(argv[++i], 1, 240, &v)) {
                fprintf(stderr, "pixel: --fps must be an integer from 1 to 240\n");
                return 2;
            }
            cfg.fps = (int)v;
        } else if (strcmp(a, "--title") == 0 && i + 1 < argc)
            cfg.title = argv[++i];
        else if (strcmp(a, "--background") == 0 && i + 1 < argc) {
            if (!parse_background(argv[++i])) {
                fprintf(stderr, "pixel: --background takes a color RRGGBB\n");
                return 2;
            }
        } else if (strcmp(a, "--frames") == 0 && i + 1 < argc) {
            if (!parse_long(argv[++i], 1, 1000000000L, &v)) {
                fprintf(stderr, "pixel: --frames must be an integer from 1 to 1000000000\n");
                return 2;
            }
            cfg.frames = v;
        } else if (strcmp(a, "--buttons") == 0 && i + 1 < argc)
            cfg.buttons = argv[++i];
        else if (strcmp(a, "--keys") == 0 && i + 1 < argc)
            cfg.keys = argv[++i];
        else if (strcmp(a, "--mouse") == 0 && i + 1 < argc)
            cfg.mouse = argv[++i];
        else if (strcmp(a, "--touch") == 0 && i + 1 < argc)
            cfg.touch = argv[++i];
        else if (strcmp(a, "--shot") == 0 && i + 1 < argc)
            cfg.shot = argv[++i];
        else if (strcmp(a, "--audio-out") == 0 && i + 1 < argc)
            cfg.audio_out = argv[++i];
        else if (strcmp(a, "--root") == 0 && i + 1 < argc)
            cfg.root = argv[++i];
        else if (strcmp(a, "--hostlist") == 0 && i + 1 < argc)
            cfg.hostlist = argv[++i];
        else if (a[0] != '-' && cfg.program == NULL)
            cfg.program = a;
        else
            return usage();
    }
    return -1;
}

static int app_init(void) {
    /* cfg checked, the state, the program read and run (its top level), the window: -1 (the frames come),
       or the exit code (--hostlist written, or what went wrong) */
    char why[256];
    int rc;
    if (cfg.fps < 1 || cfg.fps > 240) {
        fprintf(stderr, "pixel: --fps must be an integer from 1 to 240\n");
        return 2;
    }
    if (cfg.audio_out != NULL && !cfg.headless) {
        fprintf(stderr, "pixel: --audio-out is for --headless\n");
        return 2;
    }
    if (!check_script("--keys", 0, cfg.keys) || !check_script("--mouse", 1, cfg.mouse) ||
        !check_script("--touch", 2, cfg.touch))
        return 2;

    run.S = sf_newstate(NULL, NULL);
    if (run.S == NULL || px_register(run.S) != SF_OK) {
        fprintf(stderr, "pixel: cannot make the state\n");
        return 1;
    }
    if (cfg.hostlist != NULL) {
        FILE *f = open_file(cfg.hostlist, "wb");
        if (f == NULL || sf_hostlist(run.S, write_file, f) != SF_OK) {
            fprintf(stderr, "pixel: cannot write %s\n", cfg.hostlist);
            return 1;
        }
        fclose(f);
        sf_close(run.S);
        return 0;
    }
    if (cfg.program == NULL)
        return usage();
    {
        size_t size = 0;
        run.data = read_file(cfg.program, &size);
        if (run.data == NULL) {
            fprintf(stderr, "pixel: cannot read %s\n", cfg.program);
            return 1;
        }
        rgb = (uint32_t *)malloc((size_t)cfg.w * (size_t)cfg.h * sizeof(uint32_t));
        if (rgb == NULL) {
            fprintf(stderr, "pixel: not enough memory for a %dx%d screen\n", cfg.w, cfg.h);
            return 1;
        }
        px_init(cfg.w, cfg.h, cfg.fps, cfg.background);
        {
            const char *fb = getenv("SOFIA_PIXEL_FORCE_FALLBACK");
            if (fb != NULL && fb[0] != 0 && fb[0] != '0')
                px.force_fallback = 1;
        }
        px_diag_init(env_on("SOFIA_PIXEL_PROFILE"), env_on("SOFIA_PIXEL_LIGHT_PLAIN"),
                     env_on("SOFIA_PIXEL_LIGHT_CHECK"));
        {
            const char *sm = getenv("SOFIA_PIXEL_SIMD");
            if (sm != NULL && sm[0] != 0) {
                if (strcmp(sm, "0") == 0 || strcmp(sm, "off") == 0)
                    pxl_set_simd(0);
                else if (strcmp(sm, "1") == 0 || strcmp(sm, "on") == 0 || strcmp(sm, "avx2") == 0)
                    pxl_set_simd(1);
                else
                    pxl_set_simd(-1);
            }
        }
        px.overlay = cfg.overlay;
        sf_setwrite(run.S, write_print, NULL);
        px.read_resource = read_resource;           /* pixel.Image and pixel.Sound read their files with it */
        if (!cfg.headless && !pxw_open(cfg.title, cfg.w, cfg.h, cfg.scale, why, sizeof why)) {
            fprintf(stderr, "%s\n", why);
            return 1;
        }
        if (!cfg.headless && pxw_audio_open(px_sound_mix)) {    /* (no sound device: the game goes on without sound) */
            px.audio_lock = pxw_audio_lock;
            px.audio_on = 1;
        }
        if (cfg.audio_out != NULL) {
            px.audio_on = 1;
            open_sound(cfg.audio_out);
        }

        rc = sf_runbytecode(run.S, run.data, size);     /* the top level and main() */
    }
    if (rc != SF_OK) {
        size_t len;
        const char *msg = sf_errormsg(run.S, &len);
        report(msg, len);
        run.failed = 1;
    }
    /* the frames (규격.md 7장): headless, until --frames N, pixel.quit(), or (without --frames) while there
       is nothing to call: no pixel.run, no update method, no timer that runs. In a window, until Esc or the
       window is closed; a scene with nothing to call also ends with any key */
    if (cfg.audio_out != NULL && !run.failed && !mix_frame()) {     /* frame 0's sound: what the top level played */
        fprintf(stderr, "pixel: cannot write %s\n", cfg.audio_out);
        run.failed = 1;
    }
    if (!cfg.headless)
        pxw_pace(cfg.fps);                      /* vsync for the display, the frame clock (규격.md 2.1) */
    return -1;
}

static int app_frame(void) {
    /* one frame (규격.md 7장): 1, and the next one comes; 0, the frames are over */
    sf_State *S = run.S;
    const char *msg;
    size_t len;
    uint64_t t0 = 0, pt = 0;                    /* (pt: SOFIA_PIXEL_PROFILE's start of a section) */
    int show, calls;
    if (run.failed || px.quitting)
        return 0;
    /* OPT-03: skip O(objects) px_has_updates() scan when headless --frames N already fixed the frame count */
    if (cfg.headless && cfg.frames > 0) {
        calls = 1;
    } else {
        calls = px_has_updates(S);
        if (cfg.headless && !calls)
            return 0;
        if (!cfg.headless && !calls && pxw_key_pressed())
            return 0;
    }
    run.rgb_valid = 0;
    run.rgb_crc_valid = 0;
    px.frame++;
    px_input_frame();                           /* keys, mouse, touch: from here to the next frame (규격.md 4.1) */
    if (cfg.headless) {
        script_buttons(px.frame, run.down);
        script_input(px.frame);
    } else if (!(run.open = pxw_poll(run.down)))
        return 0;
    else if (calls)
        pxw_key_pressed();                      /* (this frame's keys are the game's: not "any key" for the frame
                                                   after, when what they did left nothing to call) */
    if (!cfg.headless) {
        if (pxw_overlay_key())
            px.overlay = !px.overlay;
        t0 = pxw_now();
        if (run.last_frame != 0 && t0 > run.last_frame) {   /* the frame rate now: of the average frame time */
            run.gap_ns = run.gap_ns < 0 ? (double)(t0 - run.last_frame)
                                        : run.gap_ns * 0.95 + (double)(t0 - run.last_frame) * 0.05;
            px.fps_now = 1e9 / run.gap_ns;      /* (over about 20 frames) */
        }
        run.last_frame = t0;
    }
    if (px.profile) {
        px_prof_frame();
        pt = px_prof_tick();
    }
    px_set_buttons(run.down);
    px_sound_frame(S);                          /* sounds whose time is over go (규격.md 7.2) */
    px_move();                                  /* the changes a second, up to this frame's time (규격.md 5.1) */
    if ((msg = px_body_events(S, &len)) != NULL     /* what touched in its steps (규격.md 5.5) */
        || (msg = px_pointer_events(S, &len)) != NULL) {    /* objects pressed (규격.md 4.2) */
        report(msg, len);
        run.failed = 1;
    } else if (px.update_ref != 0 && !call_ref(S, px.update_ref, 1))
        run.failed = 1;
    else if ((msg = px_update(S, &len)) != NULL || (msg = px_timers(S, &len)) != NULL
             || (msg = px_scenes(S, &len)) != NULL) {
        report(msg, len);
        run.failed = 1;
    } else
        px_remove_outs(S);                      /* removeWhenOut's objects out of the screen (규격.md 5장) */
    if (px.profile)
        px_prof_add(PX_PROF_UPDATE, px_prof_tick() - pt);

    if (!cfg.headless) {
        px.update_ms = (double)(pxw_now() - t0) / 1e6;
        if (px.overlay && px.frame % 15 == 0) {
            size_t m = pxw_process_memory();
            px.process_bytes = m > 0 ? (double)m : -1;
        }
    }
    if (cfg.audio_out != NULL && !mix_frame()) {
        fprintf(stderr, "pixel: cannot write %s\n", cfg.audio_out);
        run.failed = 1;
    }
    show = !cfg.headless && pxw_show_frame();   /* (a display slower than FPS: some frames are not shown) */
    if (cfg.hashes || show) {
        make_rgb(S, 1);
        run.rgb_valid = (errmsg == NULL);
        run.rgb_frame = px.frame;
        run.rgb_crc_valid = 0;
    }
    if (cfg.hashes) {
        uint32_t crc;
        if (px.profile)
            pt = px_prof_tick();
        crc = px_crc32(rgb, (size_t)cfg.w * (size_t)cfg.h);
        if (px.profile)
            px_prof_add(PX_PROF_CRC, px_prof_tick() - pt);
        if (errmsg == NULL) {
            run.rgb_crc = crc;
            run.rgb_crc_valid = 1;
        }
        printf("frame %ld crc32 %08lx\n", px.frame, (unsigned long)crc);
    }
    if (!cfg.headless) {
        if (show) {
            if (px.profile)
                pt = px_prof_tick();
            pxw_present(rgb);
            if (px.profile)
                px_prof_add(PX_PROF_PRESENT, px_prof_tick() - pt);
        }
        pxw_wait_frame();                       /* slow game code: no catching up, the game slows down (7장) */
    }
    return !(cfg.frames > 0 && px.frame >= cfg.frames);
}

static int app_end(void) {
    /* the last frame (an error stays on it in a window until a key; headless, its line), --shot,
       --audio-out, everything let go: the exit code */
    sf_State *S = run.S;
    int failed = run.failed;
    if (!cfg.headless) {
        /* an error stays on the last frame until a key */
        int wait = run.open && failed && cfg.frames == 0;
        make_rgb(S, 1);
        pxw_key_pressed();
        while (wait && pxw_poll(run.down) && !pxw_key_pressed()) {
            if (pxw_overlay_key()) {
                px.overlay = !px.overlay;
                make_rgb(S, 1);
            }
            pxw_present(rgb);
            pxw_wait_frame();
        }
        pxw_close();
    } else {
        /* OPT-04: reuse final rgb/CRC when --frame-hashes already rendered this exact clean frame */
        uint32_t crc;
        if (run.rgb_valid && run.rgb_frame == px.frame && errmsg == NULL) {
            crc = run.rgb_crc_valid ? run.rgb_crc : px_crc32(rgb, (size_t)cfg.w * (size_t)cfg.h);
        } else {
            make_rgb(S, 0);                     /* (headless: the frame itself, not the error text) */
            crc = px_crc32(rgb, (size_t)cfg.w * (size_t)cfg.h);
        }
        printf("--- frame %ld, %dx%d, crc32 %08lx ---\n", px.frame, cfg.w, cfg.h, (unsigned long)crc);
    }
    if (cfg.shot != NULL && !px_write_png(cfg.shot, rgb, cfg.w, cfg.h, open_file)) {
        fprintf(stderr, "pixel: cannot write %s\n", cfg.shot);
        failed = 1;
    }
    if (cfg.audio_out != NULL && !close_sound()) {
        if (!run.failed)
            fprintf(stderr, "pixel: cannot write %s\n", cfg.audio_out);
        failed = 1;
    }
    if (px_diag_report())                       /* (SOFIA_PIXEL_PROFILE, SOFIA_PIXEL_LIGHT_CHECK) */
        failed = 1;
    pxw_workers_end();                          /* (headless: pxw_close was not called) */
    px_free(S);
    sf_close(S);
    free(rgb);
    free(run.data);
    free(errcopy);
    return failed ? 1 : 0;
}

int main(int argc, char **argv) {
    int rc;
#ifdef _WIN32
    char **uargv = utf8_args(&argc);
    if (uargv != NULL)
        argv = uargv;
    _setmode(_fileno(stdout), _O_BINARY);
    _setmode(_fileno(stderr), _O_BINARY);
#endif
    if ((rc = parse_args(argc, argv)) >= 0 || (rc = app_init()) >= 0)
        return rc;
    while (app_frame()) {
    }
    return app_end();
}
