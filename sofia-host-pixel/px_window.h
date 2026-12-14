/* The window of the pixel host (SDL3): opening, showing a frame (letterboxed), buttons, the frame clock. */
#ifndef PX_WINDOW_H
#define PX_WINDOW_H

#include <stddef.h>
#include <stdint.h>

int pxw_open(const char *title, int w, int h, int scale, char *why, size_t whylen);   /* 1: open */
void pxw_present(const uint32_t *rgb);         /* w * h words 0xRRGGBB */
/* the buttons now; the keys, mouse and touch since the last call go to px_key_event & co. (px_core.h).
   0: Esc or the window was closed */
int pxw_poll(int *down);
int pxw_key_pressed(void);                     /* since the last call: any key or button (not Esc, not `), a
                                                  mouse button or a finger */
int pxw_overlay_key(void);                     /* since the last call: the ` key (the status layer) */
size_t pxw_process_memory(void);              /* the process's memory in use (bytes; 0: unknown) */
uint64_t pxw_now(void);                        /* nanoseconds */
/* the frame clock (규격.md 2.1): pxw_pace once before the frames (vsync, the display's rate); each frame,
   pxw_show_frame before drawing (0: leave it out of the display, the display is slower than FPS), pxw_present
   if shown, then pxw_wait_frame (until the next frame's time). A still picture: pxw_present, pxw_wait_frame */
void pxw_pace(int fps);
int pxw_show_frame(void);
void pxw_wait_frame(void);
/* the sound device (규격.md 7.2): 1 when open; mix fills the frames it asks for, the lock held */
int pxw_audio_open(void (*mix)(float *out, int frames));
void pxw_audio_lock(int on);
void pxw_close(void);
/* Workers for the drawing (px_dobj.c, 규격.md 3장): pxw_workers, how many there are with the caller (1: none;
   the logical cores, at most PXW_MAX_WORKERS, or the environment's SOFIA_PIXEL_THREADS; started on the
   first call); pxw_parallel runs task(ctx, t, k) for the tasks t = 0 .. ntasks - 1 on n workers (k: the
   worker, 0 the caller), each worker taking the next task when it is done with one (so fast and slow cores
   share by what they can do), and returns when all are done; pxw_workers_end stops them (pxw_close too) */
#define PXW_MAX_WORKERS 16
int pxw_workers(void);
void pxw_parallel(void (*task)(void *ctx, int t, int k), void *ctx, int ntasks, int n);
void pxw_workers_end(void);
/* Workers for the physics (px_body.c: Box2D's task system, b2WorldDef.enqueueTask and finishTask, one for
   all the worlds, which step one after another): pxw_jobs, how many there are with the caller (as many as
   the drawing's, at most PXW_MAX_JOBS; started on the first call); pxw_job_start queues fn(ctx) for them and
   gives its handle, or runs it at once and gives NULL (no workers, or the queue full); pxw_job_finish(job),
   once for each handle, returns when it has run, running it itself if no worker has taken it yet, and the
   other queued jobs while it waits. pxw_workers_end stops them too */
#define PXW_MAX_JOBS 6
int pxw_jobs(void);
void *pxw_job_start(void (*fn)(void *), void *ctx);
void pxw_job_finish(void *job);

#endif
