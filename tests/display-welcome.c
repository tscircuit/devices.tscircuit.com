// Build with cc -std=c99 tests/display-welcome.c -o /tmp/display-welcome
// Run to check the startup frame. Pass a path to save an RGB preview as PPM.
#include <assert.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#define __code
static uint8_t frame[480*320*2];
static size_t length;
static void window(void) { assert(length == 0); }
static void lcd_write(uint8_t b) {
  assert(length < sizeof(frame));
  frame[length++] = b;
}
#include "../firmware/display/welcome.h"
int main(int argc, char **argv) {
  welcomeScreen();
  assert(length == sizeof(frame));
  const uint16_t bars[] = {0xffff,0xffe0,0x07ff,0x07e0,0xf81f,0xf800,0x001f,0x1082};
  FILE *out = argc == 2 ? fopen(argv[1], "wb") : NULL;
  if (out) fprintf(out, "P6\n480 320\n255\n");
  size_t ink = 0;
  for (size_t i=0; i<length; i+=2) {
    uint16_t c = frame[i]*256 + frame[i+1];
    if (i < 2*214*480) assert(c == bars[(i/2 % 480)/60]);
    else if (c != 0x1905) ink++;
    if (out) {
      fputc((c>>11)*255/31, out);
      fputc(((c>>5)&63)*255/63, out);
      fputc((c&31)*255/31, out);
    }
  }
  assert(ink>2500);
  if (out) fclose(out);
  return 0;
}
