#pragma once
#include <string>

namespace RemoteToml {

    struct Request {
        std::string channel;    // "pattern" or "ipc"
        std::string component;  // "steamclient" or "steamui"
        std::string dllPath;
    };

    struct Result {
        bool        ok        = false;
        bool        fromCache = false;
        std::string body;
        std::string sha256;
        std::string cachePath; // exact TOML path for this DLL hash, if known
    };

    // Return a valid exact-hash cache immediately and refresh it in the background.
    // A cold cache still tries mirrors and the Merlin local generator.
    Result Fetch(const Request& request);

} // namespace RemoteToml
