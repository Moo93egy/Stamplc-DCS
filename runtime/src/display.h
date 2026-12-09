#pragma once
#include "board.h"
#include "plc/runtime.h"
namespace display {
void begin(plc::Runtime& rt, board::StamPlcHal& hal, const char* deviceName);
}
