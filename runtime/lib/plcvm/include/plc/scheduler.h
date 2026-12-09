#pragma once
#include <cstddef>
#include <cstdint>

namespace plc {

// Cyclic task scheduler (IEC 61131-3 "TASK ... (INTERVAL := T#.., PRIORITY := n)").
// Non-preemptive: at each tick the highest-priority due task runs to completion.
// Priority 0 is highest. Ties: lower task index first.
struct TaskStats {
    uint32_t lastUs = 0, minUs = UINT32_MAX, maxUs = 0;
    uint32_t runs = 0, overruns = 0;   // overrun = task became due again before it ran (missed cycle)
    uint32_t jitterMaxUs = 0;          // max lateness of start vs due time
};

struct TaskSlot {
    uint32_t intervalUs = 0;   // 0 = disabled
    uint8_t priority = 0;
    uint32_t watchdogUs = 0;   // max allowed execution time, 0 = default (interval*4, min 100 ms)
    uint64_t nextDueUs = 0;
    TaskStats stats;
};

class Scheduler {
public:
    static constexpr size_t kMaxTasks = 8;
    static constexpr uint32_t kMinIntervalUs = 1000;

    void reset(uint64_t nowUs);
    bool configure(size_t idx, uint32_t intervalUs, uint8_t priority, uint32_t watchdogUs);
    void clear();
    size_t count() const { return count_; }

    // Returns index of the task to run now, or -1 if none is due.
    int pickDue(uint64_t nowUs) const;
    // Report a completed run (startUs = actual start time, execUs = duration).
    void completed(size_t idx, uint64_t startUs, uint32_t execUs);
    // Microseconds until the next task is due (0 if one is due now). UINT32_MAX if no tasks.
    uint32_t usUntilNext(uint64_t nowUs) const;
    uint32_t watchdogUs(size_t idx) const;

    const TaskSlot& slot(size_t idx) const { return tasks_[idx]; }
    void resetStats();

private:
    TaskSlot tasks_[kMaxTasks];
    size_t count_ = 0;
};

}  // namespace plc
