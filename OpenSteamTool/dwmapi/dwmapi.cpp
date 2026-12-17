// Resolve System32 functions by name (or the original unnamed ordinal), never
// through this proxy's own module name. Preserve the entire legacy export ABI.
#include <windows.h>
#include <array>
#include <cwchar>

namespace {
    INIT_ONCE realOnce = INIT_ONCE_STATIC_INIT;
    HMODULE realDwm = nullptr;
    BOOL CALLBACK LoadSystemDwm(PINIT_ONCE, PVOID, PVOID*) {
        wchar_t directory[MAX_PATH]{};
        const UINT length = GetSystemDirectoryW(directory, MAX_PATH);
        if (!length || length >= MAX_PATH) return FALSE;
        if (wcscat_s(directory, L"\\dwmapi.dll") != 0) return FALSE;
        realDwm = LoadLibraryExW(directory, nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
        return realDwm != nullptr;
    }
    const char* ExportName(unsigned ordinal) {
        switch (ordinal) {
#include "dwmapi-export-names.inc"
        default: return nullptr;
        }
    }
    bool LoadMerlinRuntime(HMODULE self) {
        std::array<wchar_t, 32768> process{};
        const DWORD length = GetModuleFileNameW(nullptr, process.data(), static_cast<DWORD>(process.size()));
        if (!length || length >= process.size()) return false;
        const wchar_t* name = wcsrchr(process.data(), L'\\');
        if (_wcsicmp(name ? name + 1 : process.data(), L"steam.exe") != 0) return true;
        std::array<wchar_t, 32768> runtime{};
        const DWORD ownLength = GetModuleFileNameW(self, runtime.data(), static_cast<DWORD>(runtime.size()));
        if (!ownLength || ownLength >= runtime.size()) return false;
        wchar_t* slash = wcsrchr(runtime.data(), L'\\');
        if (!slash) return false;
        slash[1] = L'\0';
        if (wcscat_s(runtime.data(), runtime.size(), L"OpenSteamTool.dll") != 0) return false;
        return LoadLibraryW(runtime.data()) != nullptr;
    }
}
extern "C" FARPROC MerlinResolveDwmExport(unsigned ordinal) {
    if (InitOnceExecuteOnce(&realOnce, LoadSystemDwm, nullptr, nullptr)) {
        const char* name = ExportName(ordinal);
        if (const auto address = GetProcAddress(realDwm, name ? name : MAKEINTRESOURCEA(ordinal))) return address;
    }
    RaiseException(ERROR_PROC_NOT_FOUND, EXCEPTION_NONCONTINUABLE, 0, nullptr);
    return nullptr;
}
BOOL APIENTRY DllMain(HMODULE module, DWORD reason, LPVOID) {
    if (reason == DLL_PROCESS_ATTACH) {
        DisableThreadLibraryCalls(module);
        // Load the real DWM library lazily; preserve Steam-only runtime startup.
        return LoadMerlinRuntime(module);
    }
    return TRUE;
}
