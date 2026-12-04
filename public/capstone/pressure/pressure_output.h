#ifndef PRESSURE_OUTPUT_H
#define PRESSURE_OUTPUT_H

#include <Arduino.h>

// Call Serial.begin(115200) once in setup().
// Fill all 48 entries from your own sensor scan before calling this helper.
// No pins or measurement values are generated here.
inline void printPressureFrame(const int (&raw)[6][8]) {
  for (int row = 0; row < 6; ++row) {
    for (int column = 0; column < 8; ++column) {
      if (row != 0 || column != 0) Serial.print(',');
      Serial.print(raw[row][column]);
    }
  }
  Serial.println();
}

#endif
