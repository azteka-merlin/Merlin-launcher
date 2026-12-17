#pragma once
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <mutex>
#include <unordered_map>
#include <vector>

namespace DepotRecovery {
    template<class Entry>
    bool HasUsableManifest(const Entry* entries, std::size_t count) {
        if (!entries) return false;
        for (std::size_t i = 0; i < count; ++i)
            if (entries[i].ManifestGid != 0) return true;
        return false;
    }

    // Called from depot hooks, drained only on the Steam UI thread. Retain an
    // exhausted attempt budget until usable appinfo arrives or the app is removed.
    class Queue {
    public:
        using Clock = std::chrono::steady_clock;
        static constexpr unsigned MaxAttempts = 8;
        static constexpr std::size_t MaxTracked = 4096;
        static constexpr std::size_t MaxPerDrain = 32;
        static constexpr auto Interval = std::chrono::seconds(3);

        void Add(std::uint32_t id) {
            if (!id) return;
            std::lock_guard lock(mutex_);
            auto it = entries_.find(id);
            if (it == entries_.end()) {
                if (entries_.size() >= MaxTracked) return;
                it = entries_.emplace(id, State{}).first;
            }
            if (it->second.attempts < MaxAttempts) it->second.pending = true;
        }
        void Resolve(std::uint32_t id) {
            std::lock_guard lock(mutex_);
            entries_.erase(id);
        }
        std::vector<std::uint32_t> Drain(Clock::time_point now = Clock::now()) {
            std::lock_guard lock(mutex_);
            if (drained_ && now - lastDrain_ < Interval) return {};
            std::vector<std::uint32_t> ready;
            for (auto& [id, state] : entries_) {
                if (!state.pending || state.attempts >= MaxAttempts) continue;
                state.pending = false;
                ++state.attempts;
                ready.push_back(id);
                if (ready.size() == MaxPerDrain) break;
            }
            if (!ready.empty()) { lastDrain_ = now; drained_ = true; }
            return ready;
        }
    private:
        struct State { unsigned attempts = 0; bool pending = false; };
        std::mutex mutex_;
        std::unordered_map<std::uint32_t, State> entries_;
        Clock::time_point lastDrain_{};
        bool drained_ = false;
    };
}
