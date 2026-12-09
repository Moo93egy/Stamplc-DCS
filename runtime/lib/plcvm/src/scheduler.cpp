#include "plc/scheduler.h"

namespace plc {

void Scheduler::clear() {
    for (auto& t : tasks_) t = TaskSlot{};
    count_ = 0;
}

bool Scheduler::configure(size_t idx, uint32_t intervalUs, uint8_t priority, uint32_t watchdogUs) {
    if (idx >= kMaxTasks) return false;
    if (intervalUs != 0 && intervalUs < kMinIntervalUs) intervalUs = kMinIntervalUs;
    tasks_[idx].intervalUs = intervalUs;
    tasks_[idx].priority = priority;
    tasks_[idx].watchdogUs = watchdogUs;
    tasks_[idx].stats = TaskStats{};
    if (idx + 1 > count_) count_ = idx + 1;
    return true;
}

void Scheduler::reset(uint64_t nowUs) {
    for (size_t i = 0; i < count_; i++) tasks_[i].nextDueUs = nowUs;  // all tasks run once at start
}

int Scheduler::pickDue(uint64_t nowUs) const {
    int best = -1;
    for (size_t i = 0; i < count_; i++) {
        const auto& t = tasks_[i];
        if (!t.intervalUs || t.nextDueUs > nowUs) continue;
        if (best < 0 || t.priority < tasks_[best].priority) best = static_cast<int>(i);
    }
    return best;
}

void Scheduler::completed(size_t idx, uint64_t startUs, uint32_t execUs) {
    auto& t = tasks_[idx];
    auto& s = t.stats;
    s.runs++;
    s.lastUs = execUs;
    if (execUs < s.minUs) s.minUs = execUs;
    if (execUs > s.maxUs) s.maxUs = execUs;
    uint32_t late = startUs > t.nextDueUs ? static_cast<uint32_t>(startUs - t.nextDueUs) : 0;
    if (late > s.jitterMaxUs) s.jitterMaxUs = late;
    t.nextDueUs += t.intervalUs;
    uint64_t end = startUs + execUs;
    if (t.nextDueUs <= end) {
        // Missed one or more cycles: count them and re-phase (no burst catch-up).
        uint64_t missed = (end - t.nextDueUs) / t.intervalUs + 1;
        s.overruns += static_cast<uint32_t>(missed);
        t.nextDueUs += missed * t.intervalUs;
    }
}

uint32_t Scheduler::usUntilNext(uint64_t nowUs) const {
    uint64_t best = UINT64_MAX;
    for (size_t i = 0; i < count_; i++) {
        const auto& t = tasks_[i];
        if (!t.intervalUs) continue;
        if (t.nextDueUs <= nowUs) return 0;
        if (t.nextDueUs - nowUs < best) best = t.nextDueUs - nowUs;
    }
    return best == UINT64_MAX ? UINT32_MAX : static_cast<uint32_t>(best);
}

uint32_t Scheduler::watchdogUs(size_t idx) const {
    const auto& t = tasks_[idx];
    if (t.watchdogUs) return t.watchdogUs;
    uint64_t w = static_cast<uint64_t>(t.intervalUs) * 4;
    return w < 100000 ? 100000 : (w > 0xFFFFFFFFu ? 0xFFFFFFFFu : static_cast<uint32_t>(w));
}

void Scheduler::resetStats() {
    for (auto& t : tasks_) t.stats = TaskStats{};
}

}  // namespace plc
