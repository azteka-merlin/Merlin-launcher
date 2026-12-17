#include "RemoteToml.h"
#include "MerlinLocalFallback.h"
#include "OSTPlatform/include/Http.h"
#include "Utils/Config/Config.h"
#include "Utils/Logging/Log.h"
#include "Utils/SteamMetadata/SteamDiagnostics.h"

#include <chrono>
#include <filesystem>
#include <fstream>
#include <string_view>
#include <vector>
#include <atomic>
#include <memory>
#include <mutex>
#include <optional>
#include <unordered_set>
#include <windows.h>
#include <toml++/toml.hpp>
#ifdef MERLIN_METADATA_TESTS
#include <thread>
#include <stdexcept>
#endif

namespace RemoteToml {

namespace {
    constexpr std::size_t MaxMetadataBytes = 256 * 1024;
    constexpr const char* kDefaultTemplates[] = {
        "https://cdn.jsdelivr.net/gh/madoiscool/steam-monitor@{channel}/{component}/{sha256}.toml",
        "https://git.lua.tools/luatools/steam-monitor/raw/branch/{channel}/{component}/{sha256}.toml",
        "https://raw.githubusercontent.com/madoiscool/steam-monitor/{channel}/{component}/{sha256}.toml",
    };
    std::mutex refreshMutex;
    std::unordered_set<std::string> activeRefreshes;
    std::atomic<unsigned> nextTemp{0};

    static bool HasPlaceholder(std::string_view text, std::string_view placeholder)
    {
        return text.find(placeholder) != std::string_view::npos;
    }

    static bool IsValidTemplate(std::string_view urlTemplate)
    {
        return HasPlaceholder(urlTemplate, "{channel}") &&
               HasPlaceholder(urlTemplate, "{component}") &&
               HasPlaceholder(urlTemplate, "{sha256}");
    }

    static void ReplaceAll(std::string& text,
                           std::string_view from,
                           std::string_view to)
    {
        size_t pos = 0;
        while ((pos = text.find(from, pos)) != std::string::npos) {
            text.replace(pos, from.size(), to);
            pos += to.size();
        }
    }

    static std::string ExpandTemplate(std::string urlTemplate,
                                      const Request& request,
                                      std::string_view sha256)
    {
        ReplaceAll(urlTemplate, "{channel}", request.channel);
        ReplaceAll(urlTemplate, "{component}", request.component);
        ReplaceAll(urlTemplate, "{sha256}", sha256);
        return urlTemplate;
    }

    static std::vector<std::string> BuildUrlTemplates()
    {
        const std::string remoteUrlTemplate = Config::GetRemoteUrlTemplate();
        if (remoteUrlTemplate.empty())
            return { std::begin(kDefaultTemplates), std::end(kDefaultTemplates) };

        if (!IsValidTemplate(remoteUrlTemplate)) {
            LOG_WARN("RemoteToml: remote.url_template must contain "
                     "{channel}, {component}, and {sha256}; remote fetch disabled");
            return {};
        }

        return { remoteUrlTemplate };
    }
    static bool ValidMetadata(const std::string& body) {
        if (body.empty() || body.size() > MaxMetadataBytes) return false;
        try {
            const auto table = toml::parse(body);
            // Both pattern and IPC formats contain tables of function metadata.
            for (const auto& [key, value] : table) if (value.is_table()) return true;
        } catch (const toml::parse_error&) { }
        return false;
    }

    static std::optional<std::string> ReadCache(const std::filesystem::path& path) {
        std::error_code ec;
        const auto size = std::filesystem::file_size(path, ec);
        if (ec || !size || size > MaxMetadataBytes) return std::nullopt;
        std::ifstream file(path, std::ios::binary);
        std::string body(static_cast<std::size_t>(size), '\0');
        if (!file.read(body.data(), static_cast<std::streamsize>(size)) || !ValidMetadata(body)) return std::nullopt;
        return body;
    }

    static void WriteCache(const std::filesystem::path& path, const std::string& body) {
        const auto temporary = std::filesystem::path(path.wstring() + L"." +
            std::to_wstring(GetCurrentProcessId()) + L"." + std::to_wstring(nextTemp++) + L".tmp");
        {
            std::ofstream file(temporary, std::ios::binary | std::ios::trunc);
            if (!file || !file.write(body.data(), static_cast<std::streamsize>(body.size())) || !file.flush()) {
                file.close();
                std::error_code ec; std::filesystem::remove(temporary, ec);
                LOG_WARN("RemoteToml: unable to write temporary cache");
                return;
            }
        }
        // Readers see the old complete file or the new complete file. A failed
        // write/rename never truncates usable compatibility metadata.
        if (!MoveFileExW(temporary.c_str(), path.c_str(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
            std::error_code ec; std::filesystem::remove(temporary, ec);
            LOG_WARN("RemoteToml: unable to replace cache atomically");
        }
    }

    static std::vector<std::string> Urls(const Request& request, const std::string& sha) {
        auto urls = BuildUrlTemplates();
        for (auto& url : urls) url = ExpandTemplate(url, request, sha);
        return urls;
    }

    static OSTPlatform::Http::Result Download(const std::vector<std::string>& urls,
                                              const std::filesystem::path& cachePath) {
        OSTPlatform::Http::Result last;
        for (const auto& url : urls) {
            last = OSTPlatform::Http::Execute(L"GET", url.c_str(), nullptr, 0, nullptr,
                2500, 2500, 5000, 5000, static_cast<uint32_t>(MaxMetadataBytes));
            if (last.ok && last.status == 200 && ValidMetadata(last.body)) {
                WriteCache(cachePath, last.body);
                return last;
            }
            LOG_WARN("RemoteToml: mirror failed or returned invalid metadata (HTTP {})", last.status);
        }
        last.ok = false;
        return last;
    }

    struct RefreshTask {
        std::vector<std::string> urls;
        std::filesystem::path cache;
        std::string key;
        HMODULE module;
    };

    static void FinishRefresh(const std::string& key) {
        std::lock_guard lock(refreshMutex);
        activeRefreshes.erase(key);
    }

    static DWORD WINAPI RefreshWorker(void* context) {
        HMODULE module;
        {
            std::unique_ptr<RefreshTask> task(static_cast<RefreshTask*>(context));
            module = task->module;
            try { Download(task->urls, task->cache); }
            catch (...) { LOG_WARN("RemoteToml: background refresh failed; keeping cached metadata"); }
            FinishRefresh(task->key);
        }
        // Keep this DLL mapped until the worker has destroyed every C++ object.
        // No joining network threads from DllMain and no execution after unload.
        FreeLibraryAndExitThread(module, 0);
    }

    static void Refresh(std::vector<std::string> urls, const std::filesystem::path& path) {
        if (urls.empty()) return;
        const auto key = path.string();
        {
            std::lock_guard lock(refreshMutex);
            if (!activeRefreshes.insert(key).second) return;
        }
        HMODULE module = nullptr;
        if (!GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS,
                reinterpret_cast<LPCWSTR>(&RefreshWorker), &module)) {
            FinishRefresh(key); return;
        }
        RefreshTask* task = nullptr;
        try { task = new RefreshTask{std::move(urls), path, key, module}; }
        catch (...) { FinishRefresh(key); FreeLibrary(module); return; }
        HANDLE thread = CreateThread(nullptr, 0, RefreshWorker, task, 0, nullptr);
        if (thread) CloseHandle(thread);
        else { delete task; FinishRefresh(key); FreeLibrary(module); }
    }
} // namespace

Result Fetch(const Request& request) {
    namespace fs = std::filesystem;
    Result out;
    out.sha256 = SteamDiagnostics::Sha256Of(request.dllPath);
    if (out.sha256.empty()) return out;
    const fs::path cachePath = fs::path(request.dllPath).parent_path() / "opensteamtool" /
        request.channel / request.component / (out.sha256 + ".toml");
    out.cachePath = cachePath.string();
    std::error_code ec;
    fs::create_directories(cachePath.parent_path(), ec);
    if (ec) LOG_WARN("RemoteToml: cache directory could not be created");

    if (auto body = ReadCache(cachePath)) {
        out.ok = true;
        out.fromCache = true;
        out.body = std::move(*body);
        Refresh(Urls(request, out.sha256), cachePath);
        return out;
    }

    const auto remote = Download(Urls(request, out.sha256), cachePath);
    if (remote.ok) { out.ok = true; out.body = remote.body; return out; }

    // Preserve Merlin's local signature/IPC generation when neither cache nor
    // mirrors can supply metadata for this exact installed Steam DLL hash.
    if (MerlinLocalFallback::TryGenerate(request)) {
        if (auto body = ReadCache(cachePath)) {
            out.ok = true; out.fromCache = true; out.body = std::move(*body);
        }
    }
    return out;
}

#ifdef MERLIN_METADATA_TESTS
void WaitForRefreshesForTesting() {
    for (unsigned i = 0; i < 500; ++i) {
        { std::lock_guard lock(refreshMutex); if (activeRefreshes.empty()) return; }
        std::this_thread::sleep_for(std::chrono::milliseconds(10));
    }
    throw std::runtime_error("metadata refresh did not finish");
}
#endif
} // namespace RemoteToml
