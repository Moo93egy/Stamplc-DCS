CXX ?= g++
CXXFLAGS ?= -std=gnu++17 -O2 -Wall -Wextra -Wno-unused-parameter
SRC = sim_main.cpp $(wildcard ../../lib/plcvm/src/*.cpp)
stamplc_sim: $(SRC) $(wildcard ../../lib/plcvm/include/plc/*.h)
	$(CXX) $(CXXFLAGS) -I../../lib/plcvm/include -I../../lib/ArduinoJson/src -o $@ $(SRC) -lpthread
