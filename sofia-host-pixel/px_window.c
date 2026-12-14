/* The window of the pixel host, with SDL3 (규격.md 1장, 2.1).

   The game's screen is a streaming texture of w x h points drawn with "nearest" scaling. The renderer's
   logical presentation is LETTERBOX: whatever size the window is dragged to, the picture keeps its aspect
   ratio, fills the window as far as it can, and the rest is black.

   The frame clock (pxw_pace, pxw_show_frame, pxw_wait_frame; 규격.md 2.1). Vsync is on for every display
   (every refresh; adaptive vsync if the driver has only that, which may tear a late frame; off only if it
   has none), so a picture that changes fast does not tear, and a clock (due_ns, SDL_DelayPrecise) paces the
   frames:
   - The display's rate within 0.5% of FPS (59.94 Hz and 60): the clock runs a little faster than the display
     (locked), so in the steady state the present's wait for the display sets the time; a frame that comes
     late re-sets the clock to now. When the present does not wait (a minimized window), the clock paces
     (then the game runs 0.5% fast).
   - Else (144 Hz and 60 FPS, a display slower than FPS, a rate not known) the clock at FPS.
   A display slower than FPS (its rate below FPS, not known, or measured: presents that wait 1.5 frames or
   more, 30 shown frames in a row, which also ends locked) makes the present wait. That wait is owed to the
   game (debt_ns): the clock may stay behind by as much, and a frame that begins a whole frame late because
   of it, whose own work fits in a frame, is left out of the display (at most MAX_SKIP in a row), so the game
   keeps its speed. Lateness beyond the debt (slow game code or drawing) re-sets the clock to now: nothing is
   made up, the game slows down (규격.md 7장). */
#ifdef _WIN32                           /* before sofia.h: a Windows header has an enum member SF_ERROR */
#include <windows.h>
#include <psapi.h>                      /* GetProcessMemoryInfo (kernel32 on Windows 7 and later) */
#endif
#include <SDL3/SDL.h>

#include "px_core.h"
#include "px_window.h"

static SDL_Window *win;
static SDL_Renderer *ren;
static SDL_Texture *tex;
static SDL_Gamepad *pad;
static int W, H, any_key, overlay_key;
static SDL_AudioStream *audio;          /* the sound device's stream (NULL: none, no sound) */
static void (*mixer)(float *out, int frames);
static int fps_want;                    /* the game's frames a second (pxw_pace) */
static int vsync_on;                    /* vsync (every refresh, or adaptive) is on */
static int locked;                      /* the display's rate is FPS: its refresh sets the time (see the top) */
static int slow;                        /* the display is slower than FPS (reported, not known, or measured) */
static int slow_runs;                   /* shown frames in a row whose present waited 1.5 frames or more */
static int vsync_again;                 /* another display, a display's mode changed, the window restored */
static uint64_t period_ns;              /* the clock's frame */
static uint64_t due_ns, start_ns;       /* when this frame was due; when it began (the last wait's end) */
static uint64_t debt_ns;                /* the time the display made the game wait, not made up yet */
static uint64_t present_call, block_ns; /* when the last SDL_RenderPresent was called; how long it took */
static int presented, skipped;          /* pxw_present since pxw_wait_frame; frames left out in a row */
#define MAX_SKIP 7                      /* (240 FPS on a 30 Hz display) */

static void SDLCALL feed(void *ud, SDL_AudioStream *stream, int additional, int total) {
    /* SDL's audio thread, the stream locked: more frames of the mixed sound */
    float buf[2 * 1024];
    (void)ud;
    (void)total;
    while (additional > 0) {
        int frames = (additional + 7) / 8;
        if (frames > 1024)
            frames = 1024;
        mixer(buf, frames);
        SDL_PutAudioStreamData(stream, buf, frames * 8);
        additional -= frames * 8;
    }
}

int pxw_audio_open(void (*mix)(float *out, int frames)) {
    /* the default sound device as a stream of stereo float frames; 0 (no sound, the game goes on) without one */
    SDL_AudioSpec spec;
    spec.format = SDL_AUDIO_F32;
    spec.channels = 2;
    spec.freq = PX_AUDIO_RATE;
    if (!SDL_InitSubSystem(SDL_INIT_AUDIO))
        return 0;
    mixer = mix;
    audio = SDL_OpenAudioDeviceStream(SDL_AUDIO_DEVICE_DEFAULT_PLAYBACK, &spec, feed, NULL);
    if (audio == NULL)
        return 0;
    SDL_ResumeAudioStreamDevice(audio);
    return 1;
}

void pxw_audio_lock(int on) {
    if (audio != NULL) {
        if (on)
            SDL_LockAudioStream(audio);
        else
            SDL_UnlockAudioStream(audio);
    }
}

static int make_screen(void) {
    /* the screen's texture (streaming, w x h, "nearest") and the letterbox, on the renderer there is: 1 made.
       Again when the render device was made again (its textures went with it) or a new renderer was made */
    if (tex != NULL)
        SDL_DestroyTexture(tex);
    tex = ren != NULL ? SDL_CreateTexture(ren, SDL_PIXELFORMAT_XRGB8888, SDL_TEXTUREACCESS_STREAMING, W, H) : NULL;
    if (tex == NULL || !SDL_SetTextureScaleMode(tex, SDL_SCALEMODE_NEAREST)
        || !SDL_SetRenderLogicalPresentation(ren, W, H, SDL_LOGICAL_PRESENTATION_LETTERBOX)) {
        if (tex != NULL)
            SDL_DestroyTexture(tex);
        tex = NULL;
        return 0;
    }
    return 1;
}

int pxw_open(const char *title, int w, int h, int scale, char *why, size_t whylen) {
    SDL_Rect ub;
    int availw = 1024, availh = 768, ww, wh;
    W = w;
    H = h;
    /* no made-up events: the host itself makes a finger the mouse's left button (규격.md 4.1), the same in
       the window and in the headless mode. (A pen stays a mouse.) */
    SDL_SetHint(SDL_HINT_TOUCH_MOUSE_EVENTS, "0");
    SDL_SetHint(SDL_HINT_MOUSE_TOUCH_EVENTS, "0");
    SDL_SetHint(SDL_HINT_PEN_TOUCH_EVENTS, "0");
    if (!SDL_Init(SDL_INIT_VIDEO | SDL_INIT_GAMEPAD)) {
        SDL_snprintf(why, whylen, "cannot open a window: %s", SDL_GetError());
        return 0;
    }
    if (SDL_GetDisplayUsableBounds(SDL_GetPrimaryDisplay(), &ub)) {
        availw = ub.w - 32;                     /* room for the frame and the title bar */
        availh = ub.h - 64;
    }
    if (availw < 64)
        availw = 64;
    if (availh < 64)
        availh = 64;
    if (scale < 1) {                            /* the largest whole number that fits */
        scale = availw / w < availh / h ? availw / w : availh / h;
        if (scale < 1)
            scale = 1;
    }
    /* BUG-11: compare before multiplying to prevent 32-bit int overflow on huge scale */
    if (scale > availw / w || scale > availh / h) { /* too big: as big as fits, same aspect (letterbox inside) */
        double f = (double)availw / w < (double)availh / h ? (double)availw / w : (double)availh / h;
        ww = (int)(w * f);
        wh = (int)(h * f);
        if (ww < 1)
            ww = 1;
        if (wh < 1)
            wh = 1;
    } else {
        ww = (int)((int64_t)w * (int64_t)scale);
        wh = (int)((int64_t)h * (int64_t)scale);
    }
    win = SDL_CreateWindow(title, ww, wh, SDL_WINDOW_RESIZABLE);
    ren = win != NULL ? SDL_CreateRenderer(win, NULL) : NULL;
    if (!make_screen()) {
        SDL_snprintf(why, whylen, "cannot open a window: %s", SDL_GetError());
        pxw_close();
        return 0;
    }
    SDL_SetWindowMinimumSize(win, 1, 1);
    return 1;
}

static void set_vsync(void) {
    const SDL_DisplayMode *m = SDL_GetCurrentDisplayMode(SDL_GetDisplayForWindow(win));
    double hz = 0;
    if (m != NULL)
        hz = m->refresh_rate_numerator > 0 && m->refresh_rate_denominator > 0
                 ? (double)m->refresh_rate_numerator / m->refresh_rate_denominator : m->refresh_rate;
    vsync_on = SDL_SetRenderVSync(ren, 1) || SDL_SetRenderVSync(ren, SDL_RENDERER_VSYNC_ADAPTIVE);
    if (!vsync_on)
        SDL_SetRenderVSync(ren, SDL_RENDERER_VSYNC_DISABLED);   /* (the driver has none: the clock alone) */
    locked = vsync_on && hz > 0 && SDL_fabs(hz - fps_want) <= fps_want * 0.005;
    slow = !(hz >= fps_want * 0.995);           /* (below FPS, or not known) */
    period_ns = locked ? (uint64_t)(1e9 / hz * 0.995) : 1000000000ull / (uint64_t)fps_want;
    due_ns = start_ns = SDL_GetTicksNS();
    debt_ns = 0;
    slow_runs = skipped = presented = 0;
}

void pxw_pace(int fps) {
    fps_want = fps;
    set_vsync();
}

int pxw_show_frame(void) {
    /* 0: leave this frame out of the display: it began a whole frame late because of the display (the clock
       stays behind only by the debt, see pxw_wait_frame), and its own work so far fits in a frame */
    uint64_t now = SDL_GetTicksNS();
    if (vsync_on && slow && skipped < MAX_SKIP && start_ns >= due_ns + period_ns && now - start_ns <= period_ns) {
        skipped++;
        return 0;
    }
    skipped = 0;
    return 1;
}

static void count_present(uint64_t work_ns) {
    /* a shown frame: its present's wait is owed to the game; a display slower than its rate is found */
    if (!vsync_on)
        return;
    if (slow) {
        debt_ns += block_ns;
        if (debt_ns > MAX_SKIP * period_ns)
            debt_ns = MAX_SKIP * period_ns;
    } else if (block_ns >= period_ns + period_ns / 2 && work_ns <= period_ns) {
        if (++slow_runs >= 30) {                /* (e.g. another refresh rate than the one reported) */
            slow = 1;
            if (locked) {
                locked = 0;
                period_ns = 1000000000ull / (uint64_t)fps_want;
            }
        }
    } else
        slow_runs = 0;
}

void pxw_wait_frame(void) {
    /* after each frame (shown or not), and after each pxw_present of a still picture: until the next frame's
       time (규격.md 2.1, 7장) */
    uint64_t now = SDL_GetTicksNS();
    if (presented)
        count_present(present_call - start_ns);
    presented = 0;
    due_ns += period_ns;
    if (now > due_ns && now - due_ns > debt_ns) {   /* late, not only because of the display: from now on */
        due_ns = now;
        debt_ns = 0;
    } else if (due_ns > now) {                  /* in time: nothing owed */
        SDL_DelayPrecise(due_ns - now);
        debt_ns = 0;
    }
    start_ns = SDL_GetTicksNS();
    if (vsync_again) {                          /* (after the wait: the clock starts again from here) */
        vsync_again = 0;
        set_vsync();
    }
}

void pxw_present(const uint32_t *rgb) {
    if (tex == NULL)
        return;                                 /* (the render device is gone and no new one: not shown) */
    SDL_UpdateTexture(tex, NULL, rgb, W * 4);   /* (every frame all of it: a texture made again is whole) */
    SDL_SetRenderDrawColor(ren, 0, 0, 0, 255);  /* the letterbox bars */
    SDL_RenderClear(ren);
    SDL_RenderTexture(ren, tex, NULL, NULL);
    present_call = SDL_GetTicksNS();            /* (the work before it is the frame's, see count_present) */
    block_ns = SDL_RenderPresent(ren) ? SDL_GetTicksNS() - present_call : 0;   /* (failed: no wait) */
    presented = 1;
}

/* the key of a scancode (규격.md 4.1); -1: none. The digits are the row above the letters. */
static int key_of(SDL_Scancode sc) {
    if (sc >= SDL_SCANCODE_A && sc <= SDL_SCANCODE_Z)
        return PX_KEY_A + (int)(sc - SDL_SCANCODE_A);
    if (sc >= SDL_SCANCODE_1 && sc <= SDL_SCANCODE_9)
        return PX_KEY_0 + 1 + (int)(sc - SDL_SCANCODE_1);
    if (sc >= SDL_SCANCODE_F1 && sc <= SDL_SCANCODE_F12)
        return PX_KEY_F1 + (int)(sc - SDL_SCANCODE_F1);
    switch (sc) {
    case SDL_SCANCODE_0: return PX_KEY_0;
    case SDL_SCANCODE_LEFT: return PX_KEY_LEFT;
    case SDL_SCANCODE_RIGHT: return PX_KEY_RIGHT;
    case SDL_SCANCODE_UP: return PX_KEY_UP;
    case SDL_SCANCODE_DOWN: return PX_KEY_DOWN;
    case SDL_SCANCODE_SPACE: return PX_KEY_SPACE;
    case SDL_SCANCODE_RETURN: case SDL_SCANCODE_KP_ENTER: return PX_KEY_ENTER;
    case SDL_SCANCODE_TAB: return PX_KEY_TAB;
    case SDL_SCANCODE_BACKSPACE: return PX_KEY_BACKSPACE;
    case SDL_SCANCODE_DELETE: return PX_KEY_DELETE;
    case SDL_SCANCODE_INSERT: return PX_KEY_INSERT;
    case SDL_SCANCODE_HOME: return PX_KEY_HOME;
    case SDL_SCANCODE_END: return PX_KEY_END;
    case SDL_SCANCODE_PAGEUP: return PX_KEY_PAGEUP;
    case SDL_SCANCODE_PAGEDOWN: return PX_KEY_PAGEDOWN;
    case SDL_SCANCODE_LSHIFT: case SDL_SCANCODE_RSHIFT: return PX_KEY_SHIFT;
    case SDL_SCANCODE_LCTRL: case SDL_SCANCODE_RCTRL: return PX_KEY_CTRL;
    case SDL_SCANCODE_LALT: case SDL_SCANCODE_RALT: return PX_KEY_ALT;
    default: return -1;
    }
}

/* the other scancode of a key that has two (left and right shift, ctrl, alt; the two Enters); -1: none */
static int twin(SDL_Scancode sc) {
    switch (sc) {
    case SDL_SCANCODE_RETURN: return SDL_SCANCODE_KP_ENTER;
    case SDL_SCANCODE_KP_ENTER: return SDL_SCANCODE_RETURN;
    case SDL_SCANCODE_LSHIFT: return SDL_SCANCODE_RSHIFT;
    case SDL_SCANCODE_RSHIFT: return SDL_SCANCODE_LSHIFT;
    case SDL_SCANCODE_LCTRL: return SDL_SCANCODE_RCTRL;
    case SDL_SCANCODE_RCTRL: return SDL_SCANCODE_LCTRL;
    case SDL_SCANCODE_LALT: return SDL_SCANCODE_RALT;
    case SDL_SCANCODE_RALT: return SDL_SCANCODE_LALT;
    default: return -1;
    }
}

static unsigned char held[SDL_SCANCODE_COUNT];  /* the keys down, from the events */

static void key_event(SDL_Scancode sc, int down) {
    int k, t;
    if ((int)sc < 0 || (int)sc >= SDL_SCANCODE_COUNT)
        return;
    k = key_of(sc);
    t = twin(sc);
    held[sc] = (unsigned char)down;
    if (k >= 0)
        px_key_event(k, held[sc] || (t >= 0 && held[t]));
}

static int mouse_button(Uint8 b) {
    return b == SDL_BUTTON_LEFT ? PX_MOUSE_LEFT : b == SDL_BUTTON_RIGHT ? PX_MOUSE_RIGHT
         : b == SDL_BUTTON_MIDDLE ? PX_MOUSE_MIDDLE : -1;
}

int pxw_poll(int *down) {
    SDL_Event e;
    const bool *k;
    int open = 1;
    while (SDL_PollEvent(&e)) {
        switch (e.type) {           /* mouse and touch in the screen's coordinates (letterbox off) */
        case SDL_EVENT_MOUSE_MOTION:
        case SDL_EVENT_MOUSE_BUTTON_DOWN:
        case SDL_EVENT_MOUSE_BUTTON_UP:
        case SDL_EVENT_MOUSE_WHEEL:
        case SDL_EVENT_FINGER_DOWN:
        case SDL_EVENT_FINGER_MOTION:
        case SDL_EVENT_FINGER_UP:
        case SDL_EVENT_FINGER_CANCELED:
            SDL_ConvertEventToRenderCoordinates(ren, &e);
            break;
        default:
            break;
        }
        switch (e.type) {
        case SDL_EVENT_QUIT:
        case SDL_EVENT_WINDOW_CLOSE_REQUESTED:
            open = 0;
            break;
        case SDL_EVENT_WINDOW_DISPLAY_CHANGED:
        case SDL_EVENT_WINDOW_RESTORED:        /* (minimized, the display may not have been known) */
        case SDL_EVENT_DISPLAY_CURRENT_MODE_CHANGED:
        case SDL_EVENT_DISPLAY_DESKTOP_MODE_CHANGED:
            vsync_again = 1;                    /* (another refresh rate, maybe) */
            break;
        case SDL_EVENT_RENDER_DEVICE_RESET:    /* the device was made again, without its textures (a phone's
                                                  app coming back, a driver's update): the screen's again */
            make_screen();
            vsync_again = 1;
            break;
        case SDL_EVENT_RENDER_DEVICE_LOST:     /* the device is gone for good: a new renderer, if one can be made */
            if (tex != NULL)
                SDL_DestroyTexture(tex);
            tex = NULL;
            if (ren != NULL)
                SDL_DestroyRenderer(ren);
            ren = SDL_CreateRenderer(win, NULL);
            make_screen();
            vsync_again = 1;
            break;
        case SDL_EVENT_WINDOW_FOCUS_LOST:      /* keys and buttons up, fingers lifted (규격.md 4.1) */
            SDL_memset(held, 0, sizeof held);
            px_input_release();
            break;
        case SDL_EVENT_KEY_DOWN:
            if (e.key.key == SDLK_ESCAPE)
                open = 0;
            else if (e.key.scancode == SDL_SCANCODE_GRAVE) {
                if (!e.key.repeat)
                    overlay_key = 1;            /* the status layer (규격.md 8장), not a key for the game */
            } else if (!e.key.repeat) {
                any_key = 1;
                key_event(e.key.scancode, 1);
            }
            break;
        case SDL_EVENT_KEY_UP:
            key_event(e.key.scancode, 0);
            break;
        case SDL_EVENT_MOUSE_MOTION:
            if (e.motion.which != SDL_TOUCH_MOUSEID)
                px_mouse_move(e.motion.x, e.motion.y);
            break;
        case SDL_EVENT_MOUSE_BUTTON_DOWN:
        case SDL_EVENT_MOUSE_BUTTON_UP:
            if (e.button.which != SDL_TOUCH_MOUSEID) {
                px_mouse_move(e.button.x, e.button.y);
                px_mouse_event(mouse_button(e.button.button), e.button.down);
                if (e.button.down)
                    any_key = 1;
            }
            break;
        case SDL_EVENT_MOUSE_WHEEL:
            if (e.wheel.which != SDL_TOUCH_MOUSEID)
                px_wheel_event(e.wheel.direction == SDL_MOUSEWHEEL_FLIPPED ? -e.wheel.y : e.wheel.y);
            break;
        case SDL_EVENT_FINGER_DOWN:
        case SDL_EVENT_FINGER_MOTION:
        case SDL_EVENT_FINGER_UP:
        case SDL_EVENT_FINGER_CANCELED:
            if (e.tfinger.touchID != SDL_MOUSE_TOUCHID) {
                int phase = e.type == SDL_EVENT_FINGER_DOWN ? PX_BEGIN : e.type == SDL_EVENT_FINGER_MOTION ? PX_MOVE
                                                                                                         : PX_END;
                px_finger_event(e.tfinger.touchID, e.tfinger.fingerID, phase, e.tfinger.x, e.tfinger.y);
                if (phase == PX_BEGIN)
                    any_key = 1;
            }
            break;
        case SDL_EVENT_GAMEPAD_ADDED:
            if (pad == NULL)
                pad = SDL_OpenGamepad(e.gdevice.which);
            break;
        case SDL_EVENT_GAMEPAD_REMOVED:
            if (pad != NULL && SDL_GetGamepadID(pad) == e.gdevice.which) {
                SDL_CloseGamepad(pad);
                pad = NULL;
            }
            break;
        case SDL_EVENT_GAMEPAD_BUTTON_DOWN:
            any_key = 1;
            break;
        default:
            break;
        }
    }
    k = SDL_GetKeyboardState(NULL);
    down[PX_LEFT] = k[SDL_SCANCODE_LEFT] || k[SDL_SCANCODE_A];
    down[PX_RIGHT] = k[SDL_SCANCODE_RIGHT] || k[SDL_SCANCODE_D];
    down[PX_UP] = k[SDL_SCANCODE_UP] || k[SDL_SCANCODE_W];
    down[PX_DOWN] = k[SDL_SCANCODE_DOWN] || k[SDL_SCANCODE_S];
    down[PX_A] = k[SDL_SCANCODE_Z];
    down[PX_B] = k[SDL_SCANCODE_X];
    down[PX_X] = k[SDL_SCANCODE_C];
    down[PX_Y] = k[SDL_SCANCODE_V];
    down[PX_START] = k[SDL_SCANCODE_RETURN];
    if (pad != NULL) {
        Sint16 ax = SDL_GetGamepadAxis(pad, SDL_GAMEPAD_AXIS_LEFTX), ay = SDL_GetGamepadAxis(pad, SDL_GAMEPAD_AXIS_LEFTY);
        down[PX_LEFT] |= SDL_GetGamepadButton(pad, SDL_GAMEPAD_BUTTON_DPAD_LEFT) || ax < -16000;
        down[PX_RIGHT] |= SDL_GetGamepadButton(pad, SDL_GAMEPAD_BUTTON_DPAD_RIGHT) || ax > 16000;
        down[PX_UP] |= SDL_GetGamepadButton(pad, SDL_GAMEPAD_BUTTON_DPAD_UP) || ay < -16000;
        down[PX_DOWN] |= SDL_GetGamepadButton(pad, SDL_GAMEPAD_BUTTON_DPAD_DOWN) || ay > 16000;
        down[PX_A] |= SDL_GetGamepadButton(pad, SDL_GAMEPAD_BUTTON_SOUTH);     /* by position: bottom */
        down[PX_B] |= SDL_GetGamepadButton(pad, SDL_GAMEPAD_BUTTON_EAST);      /* right */
        down[PX_X] |= SDL_GetGamepadButton(pad, SDL_GAMEPAD_BUTTON_WEST);      /* left */
        down[PX_Y] |= SDL_GetGamepadButton(pad, SDL_GAMEPAD_BUTTON_NORTH);     /* top */
        down[PX_START] |= SDL_GetGamepadButton(pad, SDL_GAMEPAD_BUTTON_START);
    }
    return open;
}

int pxw_key_pressed(void) {
    int k = any_key;
    any_key = 0;
    return k;
}

int pxw_overlay_key(void) {
    int k = overlay_key;
    overlay_key = 0;
    return k;
}

size_t pxw_process_memory(void) {
#ifdef _WIN32
    PROCESS_MEMORY_COUNTERS pmc;
    if (GetProcessMemoryInfo(GetCurrentProcess(), &pmc, sizeof pmc))
        return (size_t)pmc.WorkingSetSize;
#endif
    return 0;
}

uint64_t pxw_now(void) {
    return SDL_GetTicksNS();
}

/* ---------------------------------------------------------------- the workers */

static SDL_Thread *worker_thread[PXW_MAX_WORKERS];
static SDL_Semaphore *worker_go[PXW_MAX_WORKERS], *workers_done;
static int nworkers = -1;               /* the threads besides the caller (1 .. nworkers); -1: not started */
static void (*task_fn)(void *ctx, int t, int k);
static void *task_ctx;
static int ntasks_now;
static SDL_AtomicInt next_task, workers_quit;

static void take_tasks(int k) {
    int t;
    while ((t = SDL_AddAtomicInt(&next_task, 1)) < ntasks_now)   /* (it gives the value before) */
        task_fn(task_ctx, t, k);
}

static int SDLCALL worker(void *arg) {
    int k = (int)(intptr_t)arg;
    for (;;) {
        SDL_WaitSemaphore(worker_go[k]);        /* (the semaphores order the memory: the tasks' data is seen) */
        if (SDL_GetAtomicInt(&workers_quit))
            return 0;
        take_tasks(k);
        SDL_SignalSemaphore(workers_done);
    }
}

static int threads_wanted(void) {
    /* the logical cores, or the environment's SOFIA_PIXEL_THREADS */
    const char *e = SDL_getenv("SOFIA_PIXEL_THREADS");
    return e != NULL && *e != 0 ? SDL_atoi(e) : SDL_GetNumLogicalCPUCores();
}

int pxw_workers(void) {
    if (nworkers < 0) {
        int want = threads_wanted(), k;
        if (want > PXW_MAX_WORKERS)
            want = PXW_MAX_WORKERS;
        nworkers = 0;
        SDL_SetAtomicInt(&workers_quit, 0);
        workers_done = want > 1 ? SDL_CreateSemaphore(0) : NULL;
        for (k = 1; k < want && workers_done != NULL; k++) {   /* (as many as could be made) */
            worker_go[k] = SDL_CreateSemaphore(0);
            if (worker_go[k] == NULL)
                break;
            worker_thread[k] = SDL_CreateThread(worker, "pixel-draw", (void *)(intptr_t)k);
            if (worker_thread[k] == NULL) {
                SDL_DestroySemaphore(worker_go[k]);
                worker_go[k] = NULL;
                break;
            }
            nworkers = k;
        }
    }
    return nworkers + 1;
}

void pxw_parallel(void (*task)(void *ctx, int t, int k), void *ctx, int ntasks, int n) {
    int k;
    if (n > pxw_workers())
        n = pxw_workers();
    task_fn = task;
    task_ctx = ctx;
    ntasks_now = ntasks;
    SDL_SetAtomicInt(&next_task, 0);
    for (k = 1; k < n; k++)
        SDL_SignalSemaphore(worker_go[k]);
    take_tasks(0);
    for (k = 1; k < n; k++)
        SDL_WaitSemaphore(workers_done);
}

/* ---------------------------------------------------------------- the physics' workers */

#define NJOBS 256                       /* the slots of the queue (Box2D has a few tasks at a time: one a worker
                                           in a stage, its tree and island tasks; B2_MAX_TASKS, 256, a step) */

/* A slot is JOB_FREE until a job is queued in it, and again only when its handle is finished: Box2D
   finishes each handle once, so a handle never names another job. The queue holds the slots in the order
   they were queued; a worker, or a caller finishing a handle (it runs the others queued while it waits, so
   the caller is one of the workers), takes the next one and runs it unless someone has (JOB_QUEUED to
   JOB_TAKEN, once) */
typedef struct {
    void (*fn)(void *);
    void *ctx;
    SDL_AtomicInt state;
} Job;

enum { JOB_FREE, JOB_QUEUED, JOB_TAKEN, JOB_DONE };

static Job jobs[NJOBS];
static unsigned job_head, job_tail;     /* the next to take, the next to fill (with the mutex) */
static SDL_Mutex *job_mutex;
static SDL_Condition *job_work, *job_done;
static SDL_Thread *job_thread[PXW_MAX_JOBS];
static int njobs = -1, job_quit;        /* njobs: the threads besides the caller; -1: not started */

static void job_run(Job *j) {
    /* runs j if nobody has taken it (a worker and the caller's finish may both try) */
    if (!SDL_CompareAndSwapAtomicInt(&j->state, JOB_QUEUED, JOB_TAKEN))
        return;
    j->fn(j->ctx);
    SDL_LockMutex(job_mutex);
    SDL_SetAtomicInt(&j->state, JOB_DONE);
    SDL_BroadcastCondition(job_done);
    SDL_UnlockMutex(job_mutex);
}

static int SDLCALL job_worker(void *arg) {
    (void)arg;
    for (;;) {
        Job *j;
        SDL_LockMutex(job_mutex);
        while (job_head == job_tail && !job_quit)
            SDL_WaitCondition(job_work, job_mutex);
        if (job_quit) {
            SDL_UnlockMutex(job_mutex);
            return 0;
        }
        j = &jobs[job_head++ % NJOBS];
        SDL_UnlockMutex(job_mutex);
        job_run(j);         /* (its job run by its finish meanwhile, and the slot queued again: it runs the new
                               one, which is queued too) */
    }
}

int pxw_jobs(void) {
    if (njobs < 0) {
        int want = threads_wanted(), k;
        if (want > PXW_MAX_JOBS)
            want = PXW_MAX_JOBS;
        njobs = 0;
        job_quit = 0;
        job_head = job_tail = 0;
        for (k = 0; k < NJOBS; k++)
            SDL_SetAtomicInt(&jobs[k].state, JOB_FREE);
        if (want > 1) {
            job_mutex = SDL_CreateMutex();
            job_work = SDL_CreateCondition();
            job_done = SDL_CreateCondition();
        }
        for (k = 1; k < want && job_mutex != NULL && job_work != NULL && job_done != NULL; k++) {
            job_thread[k - 1] = SDL_CreateThread(job_worker, "pixel-physics", NULL);
            if (job_thread[k - 1] == NULL)
                break;                  /* (as many as could be made) */
            njobs = k;
        }
    }
    return njobs + 1;
}

void *pxw_job_start(void (*fn)(void *), void *ctx) {
    Job *j;
    if (pxw_jobs() <= 1) {
        fn(ctx);
        return NULL;
    }
    SDL_LockMutex(job_mutex);
    j = &jobs[job_tail % NJOBS];
    if (job_tail - job_head >= NJOBS || SDL_GetAtomicInt(&j->state) != JOB_FREE) {
        SDL_UnlockMutex(job_mutex);
        fn(ctx);                        /* (the queue full: Box2D's tasks also go on in the caller) */
        return NULL;
    }
    j->fn = fn;
    j->ctx = ctx;
    SDL_SetAtomicInt(&j->state, JOB_QUEUED);
    job_tail++;
    SDL_SignalCondition(job_work);
    SDL_UnlockMutex(job_mutex);
    return j;
}

void pxw_job_finish(void *job) {
    Job *j = (Job *)job;
    if (j == NULL)
        return;
    if (SDL_CompareAndSwapAtomicInt(&j->state, JOB_QUEUED, JOB_TAKEN)) {
        j->fn(j->ctx);                          /* (no worker took it: run here, nobody else waits on job_done) */
        SDL_SetAtomicInt(&j->state, JOB_FREE);
        return;
    }
    if (SDL_GetAtomicInt(&j->state) == JOB_DONE) {
        SDL_SetAtomicInt(&j->state, JOB_FREE);
        return;
    }
    SDL_LockMutex(job_mutex);
    while (SDL_GetAtomicInt(&j->state) != JOB_DONE) {
        if (job_head != job_tail) {             /* (another queued: run it rather than wait) */
            Job *o = &jobs[job_head++ % NJOBS];
            SDL_UnlockMutex(job_mutex);
            if (SDL_CompareAndSwapAtomicInt(&o->state, JOB_QUEUED, JOB_TAKEN)) {
                o->fn(o->ctx);                  /* (only this thread ever waits on job_done) */
                SDL_SetAtomicInt(&o->state, JOB_DONE);
            }
            SDL_LockMutex(job_mutex);
        } else
            SDL_WaitCondition(job_done, job_mutex);
    }
    SDL_SetAtomicInt(&j->state, JOB_FREE);
    SDL_UnlockMutex(job_mutex);
}

static void jobs_end(void) {
    int k;
    if (njobs < 0)
        return;
    if (job_mutex != NULL) {
        SDL_LockMutex(job_mutex);
        job_quit = 1;
        SDL_BroadcastCondition(job_work);
        SDL_UnlockMutex(job_mutex);
    }
    for (k = 0; k < njobs; k++) {
        SDL_WaitThread(job_thread[k], NULL);
        job_thread[k] = NULL;
    }
    if (job_done != NULL)
        SDL_DestroyCondition(job_done);
    if (job_work != NULL)
        SDL_DestroyCondition(job_work);
    if (job_mutex != NULL)
        SDL_DestroyMutex(job_mutex);
    job_done = job_work = NULL;
    job_mutex = NULL;
    njobs = -1;
}

void pxw_workers_end(void) {
    int k;
    jobs_end();
    if (nworkers < 0)
        return;
    SDL_SetAtomicInt(&workers_quit, 1);
    for (k = 1; k <= nworkers; k++) {
        SDL_SignalSemaphore(worker_go[k]);
        SDL_WaitThread(worker_thread[k], NULL);
        SDL_DestroySemaphore(worker_go[k]);
        worker_thread[k] = NULL;
        worker_go[k] = NULL;
    }
    if (workers_done != NULL)
        SDL_DestroySemaphore(workers_done);
    workers_done = NULL;
    nworkers = -1;
}

void pxw_close(void) {
    pxw_workers_end();
    if (audio != NULL)
        SDL_DestroyAudioStream(audio);     /* (first: the audio thread stops before the sounds go) */
    audio = NULL;
    if (pad != NULL)
        SDL_CloseGamepad(pad);
    if (tex != NULL)
        SDL_DestroyTexture(tex);
    if (ren != NULL)
        SDL_DestroyRenderer(ren);
    if (win != NULL)
        SDL_DestroyWindow(win);
    pad = NULL;
    tex = NULL;
    ren = NULL;
    win = NULL;
    SDL_Quit();
}
