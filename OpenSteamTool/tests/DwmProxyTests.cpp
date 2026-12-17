#include <windows.h>
#include <dwmapi.h>
#include <filesystem>
#include <stdexcept>
#include <iostream>
#include <thread>

static void check(bool value, const char* message) { if (!value) throw std::runtime_error(message); }
int main(int argc, char** argv) {
    check(argc == 2, "proxy path missing");
    const auto proxy = LoadLibraryW(std::filesystem::path(argv[1]).c_str());
    check(proxy != nullptr, "proxy load failed");
    check(!GetModuleHandleW(L"OpenSteamTool.dll"), "runtime loaded into non-Steam process");
    const auto base = reinterpret_cast<const BYTE*>(proxy);
    const auto dos = reinterpret_cast<const IMAGE_DOS_HEADER*>(base);
    const auto nt = reinterpret_cast<const IMAGE_NT_HEADERS*>(base + dos->e_lfanew);
    const auto directory = nt->OptionalHeader.DataDirectory[IMAGE_DIRECTORY_ENTRY_EXPORT];
    const auto exports = reinterpret_cast<const IMAGE_EXPORT_DIRECTORY*>(base + directory.VirtualAddress);
    const auto functions = reinterpret_cast<const DWORD*>(base + exports->AddressOfFunctions);
    unsigned count = 0;
    for (unsigned i = 0; i < exports->NumberOfFunctions; ++i) {
        const auto rva = functions[i];
        if (!rva) continue;
        ++count;
        check(rva < directory.VirtualAddress || rva >= directory.VirtualAddress + directory.Size, "circular PE forwarder remains");
    }
    check(count == 103, "legacy export count changed");
    wchar_t directoryPath[MAX_PATH];
    check(GetSystemDirectoryW(directoryPath, MAX_PATH) != 0, "System32 unavailable");
    const auto real = LoadLibraryExW((std::filesystem::path(directoryPath) / "dwmapi.dll").c_str(), nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
    check(real != nullptr, "real DWM load failed");
    using Composition = HRESULT (WINAPI*)(BOOL*);
    const auto indirect = reinterpret_cast<Composition>(GetProcAddress(proxy, "DwmIsCompositionEnabled"));
    const auto direct = reinterpret_cast<Composition>(GetProcAddress(real, "DwmIsCompositionEnabled"));
    check(indirect && direct, "named export missing");
    BOOL a = FALSE, b = FALSE;
    check(indirect(&a) == direct(&b) && a == b, "named proxy result differs");
    using DefWindow = BOOL (WINAPI*)(HWND, UINT, WPARAM, LPARAM, LRESULT*);
    const auto proxyDef = reinterpret_cast<DefWindow>(GetProcAddress(proxy, "DwmDefWindowProc"));
    const auto realDef = reinterpret_cast<DefWindow>(GetProcAddress(real, "DwmDefWindowProc"));
    LRESULT left = 123, right = 123;
    check(proxyDef && realDef && proxyDef(nullptr, 0, 0, 0, &left) == realDef(nullptr, 0, 0, 0, &right) && left == right,
          "stack argument forwarding differs");
    std::thread t([&] { for (int i = 0; i < 100; ++i) { BOOL value; check(SUCCEEDED(indirect(&value)), "concurrent export failed"); } });
    for (int i = 0; i < 100; ++i) { BOOL value; check(SUCCEEDED(indirect(&value)), "export failed"); }
    t.join();
    FreeLibrary(proxy); FreeLibrary(real);
    std::cout << "DWM proxy: 103 exports, no PE forwarders, System32 delegation, stack arguments and concurrency passed\n";
}
