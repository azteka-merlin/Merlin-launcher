#include "Hooks_SteamUI.h"
#include "HookManager.h"
#include "HookMacros.h"
#include "dllmain.h"
#include "steam_messages.pb.h"
#include "Utils/HookSupport/VehCommon.h"
#include "Utils/SteamMetadata/DepotRecovery.h"
#include <mutex>
#include <unordered_map>
#include <unordered_set>
#include <vector>

namespace
{
    DepotRecovery::Queue g_depotRecovery;
    RESOLVE_FUNC(RepeatedFieldUint32_Add, void, void* field, const uint32* value);

    CAPTURE_THIS_FUNC(GetAppByID, CSteamApp*, g_pController,void* pThis, AppId_t appId, bool bCreate);
    CAPTURE_THIS_FUNC(MarkAppChange,void*,g_pAppChangeSource,void* pThis,AppId_t appId, EAppChangeFlags changeFlags);

    HOOK_FUNC(FillInAppOverview, void *, void *pThis, void *pAppOverview, CSteamApp *pApp)
    {
        if (pApp && LuaConfig::HasDepot(pApp->nAppID, false))
        {
            uint32_t t = LuaConfig::GetPurchaseTime(pApp->nAppID);
            if (t)
            {
                pApp->PurchasedTime = t;
                LOG_STEAMUI_TRACE("FillInAppOverview: set PurchasedTime={} for appId={}",
                                  pApp->PurchasedTime, pApp->nAppID);
            }
        }
        return oFillInAppOverview(pThis, pAppOverview, pApp);
    }

    // Apps to drop from the library: queued off-thread, marked on the UI thread.
    std::mutex g_removalMutex;
    std::vector<AppId_t> g_pendingRemovals;
    std::unordered_set<AppId_t> g_pendingRestorations;
    std::unordered_set<AppId_t> g_removedAppIds;
    std::unordered_map<AppId_t, EAppOwnershipFlags> g_savedOwnership;

    // A full rebuild never lists removed_appid for apps still in the map
    // so re-assert our set after the snapshot is built.
    HOOK_FUNC(BuildCompleteAppOverviewChange, void, void *pController,
              CAppOverview_Change *pChange, void *optionalCallbackSlot)
    {
        oBuildCompleteAppOverviewChange(pController, pChange, optionalCallbackSlot);
        std::lock_guard<std::mutex> lock(g_removalMutex);
        if (pChange && !g_removedAppIds.empty() && oRepeatedFieldUint32_Add)
        {
            auto* field = pChange->mutable_removed_appid();
            for (AppId_t appId : g_removedAppIds){
                oRepeatedFieldUint32_Add(field, &appId);
            }
            LOG_STEAMUI_DEBUG("BuildCompleteAppOverviewChange: appended {} removed_appid entries",
                              g_removedAppIds.size());
        }
    }


    // Clearing ownership makes ShouldShowAppInLibrary() false (delta drops it,
    // the full snapshot skips it); MarkAppChange triggers the flush.
    HOOK_FUNC(CSteamUIAppControllerRunFrame, void *, void *pController)
    {
        if (CAPTURE_READY(GetAppByID) && CAPTURE_READY(MarkAppChange))
        {
            std::vector<AppId_t> draining;
            std::unordered_set<AppId_t> restoring;
            {
                std::lock_guard<std::mutex> lock(g_removalMutex);
                draining.swap(g_pendingRemovals);
                restoring.swap(g_pendingRestorations);
            }
            for (AppId_t appId : draining)
            {
                // An add can arrive after the queue was drained.
                if (LuaConfig::HasDepot(appId, false)) continue;
                if (LuaConfig::IsOwned(appId))
                {
                    LOG_STEAMUI_DEBUG("RunFrame: appId {} is owned again, skipping removal", appId);
                    continue;
                }
                if (CSteamApp *pApp = oGetAppByID(g_pController, appId, false))
                {
                    {
                        std::lock_guard<std::mutex> lock(g_removalMutex);
                        // Keep the original state for a later re-add. Never
                        // synthesize ownership for an unrelated Steam app.
                        g_savedOwnership.try_emplace(appId, pApp->OwnershipFlags);
                        LOG_STEAMUI_DEBUG("RunFrame: saved ownership {} for removed appId {}", static_cast<unsigned>(pApp->OwnershipFlags), appId);
                    }
                    // Only remove from the library if it's not already uninstalled
                    pApp->OwnershipFlags = k_EAppOwnershipFlags_None;
                    if(pApp->AppStateFlags == k_EAppStateUninstalled){
                        std::lock_guard<std::mutex> lock(g_removalMutex);
                        g_removedAppIds.insert(appId);
                    }
                }
                
                oMarkAppChange(g_pAppChangeSource, appId, EAppChangeFlags::AppInfoOrConfig);
            }
            for (AppId_t appId : restoring)
            {
                if (!LuaConfig::HasDepot(appId, false)) continue;
                CSteamApp* pApp = oGetAppByID(g_pController, appId, false);
                if (!pApp) continue;
                {
                    std::lock_guard<std::mutex> lock(g_removalMutex);
                    auto saved = g_savedOwnership.find(appId);
                    if (saved != g_savedOwnership.end()) {
                        if (!LuaConfig::IsOwned(appId))
                            pApp->OwnershipFlags = saved->second;
                        LOG_STEAMUI_DEBUG("RunFrame: restored ownership {} for appId {}", static_cast<unsigned>(pApp->OwnershipFlags), appId);
                        g_savedOwnership.erase(saved);
                    }
                    g_removedAppIds.erase(appId);
                }
                const auto flags = static_cast<EAppChangeFlags>(
                    static_cast<unsigned>(EAppChangeFlags::AddedOrCreated) |
                    static_cast<unsigned>(EAppChangeFlags::AppInfoOrConfig));
                oMarkAppChange(g_pAppChangeSource, appId, flags);
                LOG_STEAMUI_DEBUG("RunFrame: refreshed re-added appId {}", appId);
            }
        }
        if (CAPTURE_READY(MarkAppChange)) {
            for (const auto appId : g_depotRecovery.Drain()) {
                if (!LuaConfig::HasDepot(appId, false)) { g_depotRecovery.Resolve(appId); continue; }
                // MarkAppChange can synchronously rebuild appinfo and requeue the
                // app. Drain releases its mutex before invoking any Steam method.
                oMarkAppChange(g_pAppChangeSource, appId, EAppChangeFlags::AppInfoOrConfig);
            }
        }
        return oCSteamUIAppControllerRunFrame(pController);
    }
}

namespace Hooks_SteamUI
{
    void Install()
    {
        ARM_CAPTURE_U(GetAppByID);
        ARM_CAPTURE_U(MarkAppChange);

        RESOLVE_U(RepeatedFieldUint32_Add);

        HOOK_BEGIN();
        INSTALL_HOOK_U(FillInAppOverview);
        INSTALL_HOOK_U(BuildCompleteAppOverviewChange);
        INSTALL_HOOK_U(CSteamUIAppControllerRunFrame);
        HOOK_END();
    }

    void Uninstall()
    {
        UNHOOK_BEGIN();
        UNINSTALL_HOOK(FillInAppOverview);
        UNINSTALL_HOOK(BuildCompleteAppOverviewChange);
        UNINSTALL_HOOK(CSteamUIAppControllerRunFrame);
        UNHOOK_END();
    }

    void QueueRemoval(AppId_t appId)
    {
        g_depotRecovery.Resolve(appId);
        std::lock_guard<std::mutex> lock(g_removalMutex);
        g_pendingRemovals.push_back(appId);
    }

    void CancelRemoval(AppId_t appId)
    {
        g_depotRecovery.Resolve(appId);
        std::lock_guard<std::mutex> lock(g_removalMutex);
        std::erase(g_pendingRemovals, appId);
        g_removedAppIds.erase(appId);
        g_pendingRestorations.insert(appId);
    }

    void QueueReeval(AppId_t appId) { g_depotRecovery.Add(appId); }
    void ResolveReeval(AppId_t appId) { g_depotRecovery.Resolve(appId); }
}
