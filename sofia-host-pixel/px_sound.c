/* pixel.Sound (규격.md 7.2): WAV and MP3 sounds, mixed into one stereo stream of PX_AUDIO_RATE frames a second.

   A Sound is a file read into memory: a WAV decoded to 16-bit samples (this file reads WAV itself: PCM of 8,
   16, 24 or 32 bits and 32-bit float), an MP3 kept as it is and decoded while it plays (dr_mp3, px_mp3.c), so
   a long piece of music takes the memory of its file only. play() starts a voice: the same Sound can sound
   several times at once. At most PX_VOICES voices sound together; one more stops the oldest.

   Time is the frames', as everywhere in the host: a voice started on frame f plays while px.frame - f is
   under the sound's length times FPS (isPlaying), in the window and headless alike, so a program does the
   same thing with or without a sound device. The samples themselves go to the device in real time (px_window.c
   calls px_sound_mix from SDL's audio thread, the main thread locks around every change through px.audio_lock)
   or, headless with --audio-out, a frame's worth after each frame. No OS calls and no SDL here.

   A Sound that sounds keeps its object by a reference (like a display object or a timer), so
   px.Sound('boom.wav').play() plays to the end without a variable. */
#include <errno.h>
#include <math.h>
#include <stdlib.h>
#include <string.h>

#include "px_core.h"
#define DR_MP3_NO_STDIO
#include "dr_mp3.h"

#define SMAGIC 0x50585344u              /* a Snd whose init ran */
#define MAXFILE ((size_t)64 << 20)      /* a sound file: 64 MB at most */
#define CHUNK 1152                      /* MP3 frames decoded at a time (one MP3 frame's worth) */

enum { S_WAV, S_MP3 };

typedef struct Snd {
    uint32_t magic;
    int ref;                            /* its object, while a voice plays it (0: none) */
    int kind, channels;
    double rate;                        /* frames a second in the file */
    uint64_t frames;                    /* the length in the file's frames */
    double secs;                        /* the length in seconds */
    int16_t *pcm;                       /* WAV: frames * channels samples */
    unsigned char *mp3;                 /* MP3: the file */
    size_t mp3size;
    float volume;
    int voices;                         /* voices that play it */
} Snd;

typedef struct Voice {
    Snd *s;                             /* NULL: a free voice */
    int loop, done;                     /* done: the mixer reached the end (not a loop) */
    long start;                         /* px.frame when it was played */
    uint64_t order;                     /* the oldest goes first when all are taken */
    double pos;                         /* the file's frame being played, with its fraction */
    drmp3 *dec;                         /* MP3: its own decoder, and the frames [b0, b0 + n) decoded */
    float *buf;
    uint64_t b0;
    size_t n;
    int eof;
} Voice;

static Voice voice[PX_VOICES];
static uint64_t played;                 /* play() calls so far (the voices' order) */
static sf_State *state;

static void lock(int on) {
    if (px.audio_lock != NULL)
        px.audio_lock(on);
}

/* ---------------------------------------------------------------- reading WAV */

static uint32_t le32(const unsigned char *p) {
    return (uint32_t)p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24;
}

static unsigned le16(const unsigned char *p) { return (unsigned)p[0] | (unsigned)p[1] << 8; }

/* NULL, or why it cannot be read ('cannot read x.wav as WAV: <why>') */
static const char *read_wav(Snd *s, const unsigned char *b, size_t n) {
    const unsigned char *fmt = NULL, *data = NULL;
    size_t fmtlen = 0, datalen = 0, at = 12, i, count;
    unsigned tag, ch, bits, align;
    uint32_t rate;
    while (at + 8 <= n) {                       /* the chunks: 'fmt ' and 'data' (others are skipped) */
        size_t len = le32(b + at + 4), room = n - at - 8;
        if (memcmp(b + at, "fmt ", 4) == 0 && fmt == NULL) {
            fmt = b + at + 8;
            fmtlen = len < room ? len : room;
        } else if (memcmp(b + at, "data", 4) == 0 && data == NULL) {
            data = b + at + 8;
            datalen = len < room ? len : room;  /* (a file cut short: the whole frames there are) */
        }
        if (len > room)
            break;
        at += 8 + len + (len & 1);              /* (a chunk of an odd length has a pad byte) */
    }
    if (fmt == NULL || fmtlen < 16)
        return "it has no format chunk";
    if (data == NULL)
        return "it has no data chunk";
    tag = le16(fmt);
    ch = le16(fmt + 2);
    rate = le32(fmt + 4);
    align = le16(fmt + 12);
    bits = le16(fmt + 14);
    if (tag == 0xFFFE && fmtlen >= 26)          /* WAVE_FORMAT_EXTENSIBLE: the real tag opens the subformat */
        tag = le16(fmt + 24);
    if (tag != 1 && tag != 3)
        return "it is compressed (such as ADPCM); save it as PCM WAV, or use MP3";
    if (ch < 1 || ch > 2)
        return ch < 1 ? "it has no channels" : "it has more than 2 channels; save it as mono or stereo";
    if (rate < 1000 || rate > 384000)
        return "its sample rate is not from 1000 to 384000";
    if ((tag == 1 && bits != 8 && bits != 16 && bits != 24 && bits != 32) || (tag == 3 && bits != 32))
        return "its sample size is not 8, 16, 24 or 32 bits";
    if (align != ch * (bits / 8))
        return "its block size does not match its channels and sample size";
    count = datalen / align;
    if (count == 0)
        return "it has no samples";
    s->pcm = (int16_t *)malloc(count * ch * sizeof(int16_t));
    if (s->pcm == NULL)
        return "";                              /* (no memory: the caller says so) */
    for (i = 0; i < count * ch; i++) {
        const unsigned char *p = data + i * (bits / 8);
        int v;
        if (tag == 3) {
            float f;
            uint32_t u = le32(p);
            memcpy(&f, &u, sizeof f);
            f = f != f ? 0 : f > 1 ? 1 : f < -1 ? -1 : f;
            v = (int)lrintf(f * 32767.0f);
        } else if (bits == 8)
            v = ((int)p[0] - 128) * 256;
        else
            v = (int16_t)le16(p + bits / 8 - 2);  /* the top 16 bits of 16, 24 or 32 */
        s->pcm[i] = (int16_t)v;
    }
    s->kind = S_WAV;
    s->channels = (int)ch;
    s->rate = rate;
    s->frames = count;
    return NULL;
}

/* ---------------------------------------------------------------- reading MP3 */

static const char *read_mp3(Snd *s, unsigned char *b, size_t n) {
    drmp3 dec;
    drmp3_uint64 count;
    if (!drmp3_init_memory(&dec, b, n, NULL))
        return "it is damaged";
    count = drmp3_get_pcm_frame_count(&dec);    /* (decodes it once: a damaged file shows here) */
    if (dec.channels < 1 || dec.channels > 2 || dec.sampleRate < 1000 || count == 0) {
        drmp3_uninit(&dec);
        return "it is damaged";
    }
    s->kind = S_MP3;
    s->channels = (int)dec.channels;
    s->rate = dec.sampleRate;
    s->frames = count;
    s->mp3 = b;
    s->mp3size = n;
    drmp3_uninit(&dec);
    return NULL;
}

static int ends_with(const char *path, const char *ext) {
    size_t n = strlen(path), e = strlen(ext), i;
    if (n < e)
        return 0;
    for (i = 0; i < e; i++) {
        char c = path[n - e + i];
        if ((c >= 'A' && c <= 'Z' ? c + 32 : c) != ext[i])
            return 0;
    }
    return 1;
}

static void snd_init(sf_Call *c) {
    /* pixel.Sound(path): a .wav or .mp3 file, told apart by what is in it */
    Snd *s = (Snd *)sf_data(c);
    const char *path = sf_path(c, 0), *why;
    unsigned char *bytes = NULL;
    size_t n = 0;
    int wav;
    if (s->magic == SMAGIC)
        return;                                 /* (init again on the same sound: it stays as it was) */
    why = px_read_whole(c, path, MAXFILE, &bytes, &n);
    if (why != NULL)
        sf_error(c, "cannot read '%s' as a sound: %s (64 MB at most)", path, why);
    wav = n >= 12 && memcmp(bytes, "RIFF", 4) == 0 && memcmp(bytes + 8, "WAVE", 4) == 0;
    if (!wav && !ends_with(path, ".mp3") && !(n >= 3 && memcmp(bytes, "ID3", 3) == 0)
        && !(n >= 2 && bytes[0] == 0xFF && (bytes[1] & 0xE0) == 0xE0)) {
        free(bytes);
        sf_error(c, "cannot read '%s' as a sound: it is not a WAV or MP3 file", path);
    }
    s->volume = 1;
    why = wav ? read_wav(s, bytes, n) : read_mp3(s, bytes, n);
    if (why != NULL || wav)
        free(bytes);                            /* (a WAV is decoded; an MP3 keeps its bytes) */
    if (why != NULL && why[0] == 0)
        sf_error(c, "not enough memory");
    if (why != NULL)
        sf_error(c, "cannot read '%s' as %s: %s", path, wav ? "WAV" : "MP3", why);
    s->secs = (double)s->frames / s->rate;
    s->magic = SMAGIC;
}

static void snd_free(sf_State *S, void *data) {
    /* a sound object going away: no voice plays it (they hold it), so only its memory */
    Snd *s = (Snd *)data;
    (void)S;
    free(s->pcm);
    free(s->mp3);
    s->pcm = NULL;
    s->mp3 = NULL;
}

/* ---------------------------------------------------------------- voices (the main thread) */

static int playing(const Voice *v) {
    /* by the frames: started on frame start, playing while the sound's length has not gone by */
    return v->s != NULL
        && (v->loop || (double)(px.frame - v->start) < v->s->secs * px.fps * (1 - 1e-9));
}

/* take voice v off (the caller holds the lock); its decoder to free, and its sound if that was its last voice */
static Snd *detach(Voice *v, drmp3 **dec, float **buf) {
    Snd *s = v->s;
    *dec = v->dec;
    *buf = v->buf;
    memset(v, 0, sizeof *v);
    s->voices--;
    return s->voices == 0 ? s : NULL;
}

/* MP3 decoder & buffer allocation counters for leak auditing (BUG-01) */
static uint64_t mp3_dec_alloc, mp3_dec_free, mp3_buf_alloc, mp3_buf_free;

static void after_detach(Snd *last, drmp3 *dec, float *buf) {
    /* outside the lock: the decoder's memory, and the sound's reference when nothing plays it any more */
    if (dec != NULL) {
        drmp3_uninit(dec);
        free(dec);
        mp3_dec_free++;
    }
    if (buf != NULL) {
        free(buf);
        mp3_buf_free++;
    }
    if (last != NULL && last->ref > 0) {
        int ref = last->ref;
        last->ref = 0;
        sf_unref(state, ref);
    }
}

static Snd *me(sf_Call *c) {
    return (Snd *)sf_data(c);
}

static void snd_play(sf_Call *c) {
    /* s.play([loop]): a new voice from the start; true: over and over until stop() */
    Snd *s = me(c);
    int loop = !sf_isnil(c, 0) && sf_bool(c, 0), k, slot = 0, ref = 0;
    drmp3 *dec = NULL, *olddec = NULL;
    float *buf = NULL, *oldbuf = NULL;
    Snd *last = NULL;
    state = sf_state(c);
    if (s->magic != SMAGIC) {
        sf_ret(c, sf_self(c));                  /* (a subclass whose init did not call super.init: nothing) */
        return;
    }
    if (s->ref == 0) {                          /* (first, before anything changes: it may run out of memory) */
        ref = sf_ref(state, sf_self(c));
        if (ref == 0)
            sf_error(c, "not enough memory");
    }
    if (s->kind == S_MP3) {
        dec = (drmp3 *)malloc(sizeof *dec);
        if (dec != NULL)
            mp3_dec_alloc++;
        buf = (float *)malloc(CHUNK * (size_t)s->channels * sizeof(float));
        if (buf != NULL)
            mp3_buf_alloc++;
        if (dec == NULL || buf == NULL || !drmp3_init_memory(dec, s->mp3, s->mp3size, NULL)) {
            if (dec != NULL) {
                free(dec);
                mp3_dec_free++;
            }
            if (buf != NULL) {
                free(buf);
                mp3_buf_free++;
            }
            if (ref > 0)
                sf_unref(state, ref);
            sf_error(c, "not enough memory");
        }
    }
    lock(1);
    for (k = 0; k < PX_VOICES; k++) {           /* a free voice, else the oldest */
        if (voice[k].s == NULL) {
            slot = k;
            break;
        }
        if (voice[k].order < voice[slot].order)
            slot = k;
    }
    if (voice[slot].s != NULL)
        last = detach(&voice[slot], &olddec, &oldbuf);
    if (ref > 0)
        s->ref = ref;
    voice[slot].s = s;
    voice[slot].loop = loop;
    voice[slot].start = px.frame;
    voice[slot].order = ++played;
    voice[slot].dec = dec;
    voice[slot].buf = buf;
    s->voices++;
    lock(0);
    after_detach(last == s ? NULL : last, olddec, oldbuf);
    sf_ret(c, sf_self(c));
}

static void stop_voices(Snd *only) {
    /* every voice of one sound (or of all, only NULL), now */
    int k;
    for (k = 0; k < PX_VOICES; k++) {
        drmp3 *dec;
        float *buf;
        Snd *last;
        if (voice[k].s == NULL || (only != NULL && voice[k].s != only))
            continue;
        lock(1);
        last = detach(&voice[k], &dec, &buf);
        lock(0);
        after_detach(last, dec, buf);
    }
}

static void snd_stop(sf_Call *c) {
    state = sf_state(c);
    if (me(c)->magic == SMAGIC)
        stop_voices(me(c));
    sf_ret(c, sf_self(c));
}

static void snd_isPlaying(sf_Call *c) {
    int k, on = 0;
    for (k = 0; k < PX_VOICES && !on; k++)
        on = voice[k].s == me(c) && playing(&voice[k]);
    sf_retbool(c, on);
}

static void snd_setVolume(sf_Call *c) {
    double v = sf_num(c, 0);
    if (!(v >= 0 && v <= 1))
        sf_argerror(c, 0, "must be from 0 to 1");
    lock(1);
    me(c)->volume = (float)v;
    lock(0);
    sf_ret(c, sf_self(c));
}

static void snd_getVolume(sf_Call *c) { sf_retnum(c, me(c)->magic == SMAGIC ? me(c)->volume : 1); }
static void snd_getLength(sf_Call *c) { sf_retnum(c, me(c)->magic == SMAGIC ? me(c)->secs : 0); }

static const sf_Reg SOUND[] = {SF_FUNC("init", snd_init, "s"),         SF_FUNC("play", snd_play, "|b"),
                               SF_FUNC("stop", snd_stop, ""),          SF_FUNC("isPlaying", snd_isPlaying, ""),
                               SF_FUNC("setVolume", snd_setVolume, "n"), SF_FUNC("getVolume", snd_getVolume, ""),
                               SF_FUNC("getLength", snd_getLength, ""), SF_END};

int px_sound_register(sf_State *S) {
    static const sf_ClassReg SOUND_CLASS = {"Sound", NULL, NULL, SOUND, sizeof(Snd), snd_free};
    state = S;
    return sf_moduleclass(S, "pixel", &SOUND_CLASS);
}

void px_sound_frame(sf_State *S) {
    /* a new frame: the voices whose time is over go (once the mixer has played them out, when one runs) */
    int k;
    state = S;
    for (k = 0; k < PX_VOICES; k++) {
        Voice *v = &voice[k];
        if (v->s != NULL && !playing(v)) {
            drmp3 *dec = NULL;
            float *buf = NULL;
            Snd *last = NULL;
            lock(1);
            if (v->s != NULL && (v->done || !px.audio_on || (double)(px.frame - v->start) >= (v->s->secs + 0.25) * px.fps))
                last = detach(v, &dec, &buf);
            lock(0);
            after_detach(last, dec, buf);
        }
    }
}

void px_sound_free(sf_State *S) {
    state = S;
    if (S != NULL)
        stop_voices(NULL);
    {
        const char *audit = getenv("SOFIA_PIXEL_SOUND_AUDIT");
        if (audit != NULL && audit[0] != 0 && audit[0] != '0') {
            fprintf(stderr, "sound-audit dec_alloc=%llu dec_free=%llu buf_alloc=%llu buf_free=%llu\n",
                    (unsigned long long)mp3_dec_alloc, (unsigned long long)mp3_dec_free,
                    (unsigned long long)mp3_buf_alloc, (unsigned long long)mp3_buf_free);
            fflush(stderr);
        }
    }
}

void px_sound_stats(int *voices, size_t *bytes) {
    /* voices playing now (by the frames), and the memory of the sounds they play (each shared sound once) */
    int k, j;
    *voices = 0;
    *bytes = 0;
    for (k = 0; k < PX_VOICES; k++)
        if (playing(&voice[k])) {
            const Snd *s = voice[k].s;
            int seen = 0;
            (*voices)++;
            for (j = 0; j < k && !seen; j++)
                seen = playing(&voice[j]) && voice[j].s == s;
            if (!seen)
                *bytes += s->kind == S_WAV ? (size_t)s->frames * (size_t)s->channels * sizeof(int16_t) : s->mp3size;
        }
}

/* ---------------------------------------------------------------- mixing (the audio thread, the lock held) */

/* the MP3 voice's frame i, channel ch (0 past its end); its decoder runs ahead as i grows */
static float mp3_at(Voice *v, uint64_t i, int ch) {
    int chs = v->s->channels;
    while (i >= v->b0 + v->n && !v->eof) {
        drmp3_uint64 got;
        if (v->n > 0) {                         /* keep the last frame (the one before i, for the in-between) */
            memmove(v->buf, v->buf + (v->n - 1) * (size_t)chs, (size_t)chs * sizeof(float));
            v->b0 += v->n - 1;
            v->n = 1;
        }
        got = drmp3_read_pcm_frames_f32(v->dec, CHUNK - v->n, v->buf + v->n * (size_t)chs);
        if (got == 0)
            v->eof = 1;
        v->n += (size_t)got;
    }
    if (i < v->b0 || i >= v->b0 + v->n)
        return 0;
    return v->buf[(size_t)(i - v->b0) * (size_t)chs + (size_t)(ch < chs ? ch : 0)];
}

static float wav_at(const Snd *s, uint64_t i, int ch) {
    if (i >= s->frames)
        return 0;
    return s->pcm[i * (uint64_t)s->channels + (uint64_t)(ch < s->channels ? ch : 0)] * (1.0f / 32768.0f);
}

/* the end of the voice's sound in its file's frames: known for WAV; for MP3 where its decoder stopped */
static int at_end(Voice *v, uint64_t i) {
    if (v->s->kind == S_WAV)
        return i >= v->s->frames;
    mp3_at(v, i, 0);
    return v->eof && i >= v->b0 + v->n;
}

static void restart(Voice *v) {
    v->pos = 0;
    if (v->s->kind == S_MP3) {
        drmp3_seek_to_pcm_frame(v->dec, 0);
        v->b0 = 0;
        v->n = 0;
        v->eof = 0;
    }
}

void px_sound_mix(float *out, int frames) {
    /* frames stereo frames (L, R) of every voice, added at their volume, each from its file's rate by straight
       lines between its samples; -1..1 */
    int k, f;
    memset(out, 0, (size_t)frames * 2 * sizeof(float));
    for (k = 0; k < PX_VOICES; k++) {
        Voice *v = &voice[k];
        double step;
        if (v->s == NULL || v->done)
            continue;
        step = v->s->rate / PX_AUDIO_RATE;
        for (f = 0; f < frames; f++) {
            uint64_t i = (uint64_t)v->pos;
            float t = (float)(v->pos - (double)i), vol = v->s->volume;
            int ch;
            if (at_end(v, i)) {
                if (!v->loop || i == 0) {
                    v->done = 1;                /* (silent until the frames' clock lets it go) */
                    break;
                }
                restart(v);
                i = 0;
                t = 0;
            }
            for (ch = 0; ch < 2; ch++) {
                float a, b;
                if (v->s->kind == S_WAV) {
                    a = wav_at(v->s, i, ch);
                    b = i + 1 < v->s->frames ? wav_at(v->s, i + 1, ch) : v->loop ? wav_at(v->s, 0, ch) : a;
                } else {
                    a = mp3_at(v, i, ch);
                    b = mp3_at(v, i + 1, ch);
                    if (v->eof && i + 1 >= v->b0 + v->n)
                        b = a;
                }
                out[f * 2 + ch] += (a + (b - a) * t) * vol;
            }
            v->pos += step;
        }
    }
    for (f = 0; f < frames * 2; f++)
        out[f] = out[f] > 1 ? 1 : out[f] < -1 ? -1 : out[f];
}
