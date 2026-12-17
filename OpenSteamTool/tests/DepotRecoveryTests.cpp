#include "Utils/SteamMetadata/DepotRecovery.h"
#include <stdexcept>
#include <iostream>
#include <thread>

static void check(bool value) { if (!value) throw std::runtime_error("depot recovery assertion failed"); }
int main() {
    struct Depot { unsigned long long ManifestGid; };
    const Depot zero[] = {{0}, {0}}, mixed[] = {{0}, {42}};
    check(!DepotRecovery::HasUsableManifest<Depot>(nullptr, 0));
    check(!DepotRecovery::HasUsableManifest(zero, 2));
    check(DepotRecovery::HasUsableManifest(mixed, 2));
    DepotRecovery::Queue queue;
    const auto start = DepotRecovery::Queue::Clock::now();
    queue.Add(0);
    check(queue.Drain(start).empty());
    for (unsigned attempt = 0; attempt < 8; ++attempt) {
        std::thread a([&] { queue.Add(123); });
        std::thread b([&] { queue.Add(123); });
        a.join(); b.join();
        check(queue.Drain(start + std::chrono::seconds(attempt * 3)).size() == 1);
        queue.Add(123);
        check(queue.Drain(start + std::chrono::seconds(attempt * 3 + 2)).empty());
    }
    queue.Add(123);
    check(queue.Drain(start + std::chrono::seconds(30)).empty());
    queue.Resolve(123);
    queue.Add(123);
    check(queue.Drain(start + std::chrono::seconds(33)).size() == 1);
    queue.Resolve(123);
    check(queue.Drain(start + std::chrono::seconds(36)).empty());
    for (unsigned id = 1; id <= 100; ++id) queue.Add(id);
    check(queue.Drain(start + std::chrono::seconds(39)).size() == 32);
    check(queue.Drain(start + std::chrono::seconds(42)).size() == 32);
    check(queue.Drain(start + std::chrono::seconds(45)).size() == 32);
    check(queue.Drain(start + std::chrono::seconds(48)).size() == 4);
    std::cout << "Depot recovery: empty/zero/mixed, deduplication, throttle, budget and reset passed\n";
}
