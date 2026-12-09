CXX ?= g++
CXXFLAGS ?= -std=gnu++17 -O1 -g -Wall -Wextra -Wno-unused-parameter -fsanitize=address,undefined
SRC = test_main.cpp $(wildcard ../../lib/plcvm/src/*.cpp)

test_runner: $(SRC) $(wildcard ../../lib/plcvm/include/plc/*.h) image_builder.h
	$(CXX) $(CXXFLAGS) -I../../lib/plcvm/include -I../../lib/ArduinoJson/src -o $@ $(SRC) -lpthread

run: test_runner
	./test_runner

# Conformance vectors published by the engineering tool (engineering/docs/spec/vectors).
VEC_DIR ?= ../../../engineering/docs/spec/vectors
CASES ?= arith control calls timers_io fault_div0 fault_bounds strings inout demo

conformance_runner: ../conformance/runner.cpp ../../lib/plcvm/src/vm.cpp ../../lib/plcvm/src/crc.cpp
	$(CXX) $(CXXFLAGS) -I../../lib/plcvm/include -o $@ $^

conformance: conformance_runner
	python3 -I ../conformance/vectors_to_txt.py $(VEC_DIR) vectors_txt
	./conformance_runner $(VEC_DIR) vectors_txt $(CASES)

.PHONY: run conformance
