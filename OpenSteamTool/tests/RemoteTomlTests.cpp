#include "Utils/SteamMetadata/RemoteToml.h"
#include "Utils/SteamMetadata/MerlinLocalFallback.h"
#include "Utils/SteamMetadata/SteamDiagnostics.h"
#include "Utils/Config/Config.h"
#include "OSTPlatform/include/Http.h"
#include <windows.h>
#include <filesystem>
#include <fstream>
#include <mutex>
#include <condition_variable>
#include <atomic>
#include <chrono>
#include <stdexcept>
#include <iostream>

namespace RemoteToml { void WaitForRefreshesForTesting(); }
namespace fs = std::filesystem;
static std::mutex guard;
static std::condition_variable changed;
static bool block = false, entered = false, fail = false, generate = false;
static std::atomic<unsigned> calls{0}, generations{0};
static std::string hash = "hash-a", payload = "[fixture]\nversion = 2\n";
static std::string firstUrl;
static void check(bool value, const char* message) { if (!value) throw std::runtime_error(message); }
static void write(const fs::path& path, const std::string& body) {
    fs::create_directories(path.parent_path());
    std::ofstream(path, std::ios::binary) << body;
}
static std::string read(const fs::path& path) {
    std::ifstream file(path, std::ios::binary);
    return {std::istreambuf_iterator<char>(file), {}};
}
namespace Config { std::string GetRemoteUrlTemplate() { return {}; } }
namespace SteamDiagnostics { std::string Sha256Of(const std::string&) { return hash; } }
namespace OSTPlatform::Http {
Result Execute(const wchar_t*, const char* url, const void*, uint32_t, const wchar_t*,
               uint32_t, uint32_t, uint32_t, uint32_t, uint32_t maxBody) {
    check(maxBody == 256 * 1024, "metadata body must remain bounded");
    std::unique_lock lock(guard);
    if (++calls == 1) firstUrl = url;
    entered = true; changed.notify_all();
    changed.wait(lock, [] { return !block; });
    return {fail ? "" : payload, fail ? 503u : 200u, !fail};
}
}
namespace MerlinLocalFallback {
bool TryGenerate(const RemoteToml::Request& request) {
    ++generations;
    if (!generate) return false;
    write(fs::path(request.dllPath).parent_path() / "opensteamtool" / request.channel /
          request.component / (hash + ".toml"), "[local]\nversion=1\n");
    return true;
}
}
static void runTests() {
    const auto root = fs::temp_directory_path() / ("merlin-metadata-test-" + std::to_string(GetCurrentProcessId()));
    RemoteToml::Request request{"pattern", "steamclient", (root / "steamclient64.dll").string()};
    const auto cache = root / "opensteamtool/pattern/steamclient/hash-a.toml";
    write(cache, "[fixture]\nversion = 1\n");
    block = true;
    const auto begin = std::chrono::steady_clock::now();
    auto result = RemoteToml::Fetch(request);
    const auto elapsed = std::chrono::steady_clock::now() - begin;
    check(result.ok && result.fromCache && result.body.find("1") != std::string::npos, "warm cache must be immediate");
    check(elapsed < std::chrono::seconds(1), "cache waited on network");
    {
        std::unique_lock lock(guard);
        check(changed.wait_for(lock, std::chrono::seconds(2), [] { return entered; }), "refresh did not start");
    }
    check(RemoteToml::Fetch(request).fromCache, "parallel fetch lost cache");
    check(calls == 1, "duplicate background refresh");
    { std::lock_guard lock(guard); block = false; }
    changed.notify_all();
    RemoteToml::WaitForRefreshesForTesting();
    check(read(cache) == payload, "background refresh not persisted");
    check(firstUrl.find("cdn.jsdelivr.net/") != std::string::npos, "wrong first mirror");
    fail = true; calls = 0;
    check(RemoteToml::Fetch(request).fromCache, "offline cache unavailable");
    RemoteToml::WaitForRefreshesForTesting();
    check(read(cache) == payload && calls == 3, "failed mirrors damaged cache");
    hash = "hash-b"; calls = 0;
    check(!RemoteToml::Fetch(request).ok, "stale DLL hash was reused");
    check(calls == 3 && generations == 1, "cold fallback not attempted");
    generate = true;
    check(RemoteToml::Fetch(request).ok, "Merlin local generator lost");
    hash = "hash-c"; fail = false; generate = false; calls = 0;
    auto cold = RemoteToml::Fetch(request);
    check(cold.ok && !cold.fromCache && calls == 1, "cold remote fetch failed");
    check(read(cold.cachePath) == payload, "cold metadata not cached");
    write(cold.cachePath, "not = [valid"); calls = 0;
    check(!RemoteToml::Fetch(request).fromCache && calls == 1, "invalid cache was served");
    hash = "hash-d"; payload = "<html>bad gateway</html>"; calls = 0;
    check(!RemoteToml::Fetch(request).ok && calls == 3, "invalid remote payload accepted");
    payload = "[IClientFixture.Method]\nfuncHash=\"0x12345678\"\n";
    request.channel = "ipc"; calls = 0;
    auto ipc = RemoteToml::Fetch(request);
    check(ipc.ok && !ipc.fromCache && calls == 1, "IPC metadata download failed");
    check(firstUrl.find("@ipc/steamclient/hash-d.toml") != std::string::npos, "IPC cache namespace differs");
    fail = true;
    check(RemoteToml::Fetch(request).fromCache, "IPC metadata cache unavailable");
    RemoteToml::WaitForRefreshesForTesting();
    for (const auto& entry : fs::recursive_directory_iterator(root))
        check(entry.path().extension() != ".tmp", "temporary cache leaked");
    fs::remove_all(root);
    std::cout << "Metadata cache-first passed in " << std::chrono::duration_cast<std::chrono::microseconds>(elapsed).count()
              << " us with blocked network; pattern/IPC, exact hash, refresh, offline, validation and local fallback passed\n";
}

int main() {
    try { runTests(); return 0; }
    catch (const std::exception& error) { std::cerr << error.what() << '\n'; return 1; }
}
