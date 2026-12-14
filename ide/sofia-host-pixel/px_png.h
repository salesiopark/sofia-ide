/* A small PNG reader for the pixel host (규격.md 6.6): no zlib, no OS calls. */
#ifndef PX_PNG_H
#define PX_PNG_H

#include <stddef.h>
#include <stdint.h>

#define PX_PNG_MAX 2048                 /* width and height of a PNG it reads: 1..2048 */

/* The PNG in data (n bytes) as RGBA, 4 bytes a point, rows from the top: *out from malloc (the caller
   frees it), *w and *h its size. NULL when it worked, else why not (a static English text for the
   message "cannot read 'x.png' as PNG: ..."). "not enough memory" when malloc failed. */
const char *px_png_decode(const uint8_t *data, size_t n, uint8_t **out, int *w, int *h);

#endif
