import type { Component, JSX } from "solid-js";
import type { Role } from "@draft-sim/shared-types";
import { ROLE_LABELS, ROLE_COLOR, roleIconUrl } from "../utils/championRoles";

// Static CSS-mask props shared by every tinted role glyph; the per-icon
// mask-image url and the bg-color tint class are applied at the call site.
const ROLE_MASK_STYLE: JSX.CSSProperties = {
    "-webkit-mask-repeat": "no-repeat",
    "mask-repeat": "no-repeat",
    "-webkit-mask-position": "center",
    "mask-position": "center",
    "-webkit-mask-size": "contain",
    "mask-size": "contain"
};

// A position glyph tinted via CSS mask (the source SVGs are white). `active`
// roles take their per-role accent color; inactive roles read as dim slate.
export const RoleIcon: Component<{
    role: Role;
    active: boolean;
    class?: string;
    label?: string;
}> = (props) => (
    <span
        title={props.label ?? ROLE_LABELS[props.role]}
        class={`inline-block shrink-0 ${props.class ?? ""} ${
            props.active ? ROLE_COLOR[props.role].icon : "bg-slate-600"
        }`}
        style={{
            ...ROLE_MASK_STYLE,
            "-webkit-mask-image": `url(${roleIconUrl(props.role)})`,
            "mask-image": `url(${roleIconUrl(props.role)})`
        }}
    />
);
