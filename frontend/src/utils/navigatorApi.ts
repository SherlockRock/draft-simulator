import type { NavigatorSessionData } from "../contexts/NavigatorContext";
import type { TeamPool } from "@draft-sim/shared-types";
import { fetchWithRefresh } from "./apiClient";
import { track } from "./analytics";

const API_BASE = import.meta.env.VITE_API_URL || "";

export async function fetchNavigatorSessions(): Promise<NavigatorSessionData[]> {
    const response = await fetchWithRefresh(`${API_BASE}/api/navigator`, {
        credentials: "include"
    });
    if (!response.ok) throw new Error("Failed to fetch sessions");
    return response.json();
}

export async function createNavigatorSession(data: {
    our_side: "blue" | "red";
    blue_pool: TeamPool;
    red_pool: TeamPool;
    draft_mode: "standard" | "fearless" | "ironman";
    series_length: 1 | 3 | 5 | 7;
    side_swap_mode: "auto" | "manual";
    name?: string | null;
}): Promise<NavigatorSessionData> {
    const response = await fetchWithRefresh(`${API_BASE}/api/navigator`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(data)
    });
    if (!response.ok) throw new Error("Failed to create session");
    const session: NavigatorSessionData = await response.json();
    track("navigator_session_created", {
        draft_mode: data.draft_mode,
        series_length: data.series_length
    });
    return session;
}

export async function fetchNavigatorSession(id: string): Promise<NavigatorSessionData> {
    const response = await fetchWithRefresh(`${API_BASE}/api/navigator/${id}`, {
        credentials: "include"
    });
    if (!response.ok) throw new Error("Failed to fetch session");
    return response.json();
}

export interface UpdateNavigatorSessionPayload {
    name?: string | null;
    our_side?: "blue" | "red";
    blue_pool?: TeamPool;
    red_pool?: TeamPool;
    opponent_pool?: string[] | null;
    draft_mode?: "standard" | "fearless" | "ironman";
    series_length?: 1 | 3 | 5 | 7;
    side_swap_mode?: "auto" | "manual";
    status?: "setup" | "active" | "completed";
}

export async function updateNavigatorSession(
    id: string,
    data: UpdateNavigatorSessionPayload
): Promise<NavigatorSessionData> {
    const response = await fetchWithRefresh(`${API_BASE}/api/navigator/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(data)
    });
    if (!response.ok) throw new Error("Failed to update session");
    return response.json();
}

export async function deleteNavigatorSession(id: string): Promise<{ success?: boolean }> {
    const response = await fetchWithRefresh(`${API_BASE}/api/navigator/${id}`, {
        method: "DELETE",
        credentials: "include"
    });
    if (!response.ok) throw new Error("Failed to delete session");
    return response.json();
}
