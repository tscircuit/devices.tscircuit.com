#include "welcome-data.h"

// Stream the same system-font test pattern as the console, without a
// framebuffer. Each byte holds a solid run or two 3-bit coverage samples.
static void welcomeRun(uint16_t color, uint8_t count) {
  uint8_t hi = color >> 8, lo = color;
  while (count--) { lcd_write(hi); lcd_write(lo); }
}

static void welcomeScreen(void) {
  uint8_t y, i, b;
  uint16_t pos;
  window();
  for (y = 0; y < BAR_HEIGHT; y++) {
    for (i = 0; i < 8; i++) welcomeRun(welcomeBars[i], 60);
  }
  for (pos = 0; pos < sizeof(welcomeText); pos++) {
    b = welcomeText[pos];
    if (b < 128) welcomeRun(welcomeInk[0], b + 1);
    else if (b < 192) welcomeRun(welcomeInk[7], b - 127);
    else {
      welcomeRun(welcomeInk[(b >> 3) & 7], 1);
      welcomeRun(welcomeInk[b & 7], 1);
    }
  }
}
