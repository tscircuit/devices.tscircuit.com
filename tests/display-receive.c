// Compile as C99. Drive the actual display loop with a simulated USB endpoint
// and clock. Packets can arrive between two consecutive availability checks.
#include <stdint.h>
#include <assert.h>
#include <stdio.h>
#include <string.h>
#define __USB_CDC_H__
#define __code
#define __xdata
#define ROM_CHIP_ID_LO ((const uint8_t *)"ABCD")
#define bPWM2_OUT_EN 1
#define bPWM2_PIN_X 2
#define bUMS_SUSPEND 4
#define bWAK_BY_USB 8
#define PD 16
static uint8_t P1,P3_1,P3_2,P3_3,P3_4,P3_5,P1_MOD_OC,P1_DIR_PU,P3_MOD_OC,P3_DIR_PU;
static uint8_t PWM_CTRL,PWM_DATA2,PWM_CK_SE,PIN_FUNC,USB_MIS_ST,SAFE_MOD,WAKE_CTRL,PCON;
volatile uint8_t UsbConfig=1, controlLineState=1;
static uint32_t now;
static const uint8_t *rx;
static uint8_t count, delayPacket;
static char tx[256];
static size_t size;
static uint32_t millis(void) {return now;}
static void delay(uint16_t ms) {now+=ms;}
static void USBInit(void) {}
static uint8_t USBSerial_available(void) {
  if (delayPacket) {delayPacket=0; return 0;}
  return count;
}
static uint8_t USBSerial_read(void) {assert(count); count--; return *rx++;}
static void USBSerial_write(uint8_t value) {assert(size+1<sizeof(tx));tx[size++]=value;tx[size]=0;}
static void USBSerial_flush(void) {}
#include "../firmware/display/display.ino"

static void packet(const void *data, uint8_t length) {
  assert(!count);
  rx=data;
  count=length;
  loop(); loop(); loop();
  assert(!count);
}
static void expect(const char *text) {
  if (strcmp(tx,text)) {
    fprintf(stderr, "Expected [%s], got [%s]\n", text, tx);
    assert(0);
  }
  tx[0]=0; size=0;
}
int main(void) {
  const uint8_t pixelsIn[64]={0};
  setup();
  loop();
  assert(welcomeVisible && frameVisible && P3_4);
  now+=4000;
  delayPacket=1;
  packet("image\n",6);
  expect("READY\n");
  for (int i=0; i<4800; ++i) {
    now++;
    packet(pixelsIn,sizeof(pixelsIn));
  }
  expect("OK frame\n");
  assert(!remaining && !welcomeVisible);
  now=UINT32_MAX-50;
  packet("video\n",6);
  expect("READY\n");
  now+=95;
  packet(pixelsIn,64);
  assert(remaining==19200-64);
  now+=3001;
  loop();
  expect("ERR frame timeout\n");
  packet("image\n",6);
  expect("READY\n");
  packet(pixelsIn,64);
  controlLineState=0;
  loop();
  assert(!remaining);
  controlLineState=1;
  packet("id\n",3);
  assert(strstr(tx, "DEVICE tscircuit display ")==tx);
  puts("PASS startup, late arrival, 4.8 s continuous frame, clock wrap, idle timeout and DTR reset");
  return 0;
}
