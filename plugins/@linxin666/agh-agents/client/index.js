/* Agent squads — browser half.
 *
 * An interactive composer-side panel: a chip expands into a searchable command
 * palette for the squad tools, with keyboard support and a copy action that
 * puts a ready-to-send request on the clipboard. It reads no ledger and no
 * network; definitions and runs live in the host squad ledger and are reached
 * through the model-facing tools this palette names.
 */

import React from "react";

const h = React.createElement;

export function SquadPanel(props) {
  const config = (props && props.config) || {};
  const [open, setOpen] = React.useState(false);
  const [query, setQuery] = React.useState("");
  const [copied, setCopied] = React.useState("");
  const commands = Array.isArray(config.commands) ? config.commands : [];
  const needle = query.trim().toLowerCase();
  const shown = needle === ""
    ? commands
    : commands.filter((entry) => `${entry.name} ${entry.hint ?? ""}`.toLowerCase().includes(needle));

  const copy = (entry) => {
    const request = `${entry.name} — ${entry.hint ?? ""}`;
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard) {
        void navigator.clipboard.writeText(request);
      }
      setCopied(entry.name);
    } catch {
      setCopied("");
    }
  };

  return h(
    "div",
    { className: "agh-squads", "data-agh-plugin": "agent-squads" },
    h(
      "button",
      {
        type: "button",
        className: "agh-squads__toggle",
        "aria-expanded": open ? "true" : "false",
        onClick: () => setOpen((value) => !value),
      },
      h("strong", { className: "agh-squads__title" }, typeof config.title === "string" ? config.title : "Agent squads"),
      h("span", { className: "agh-squads__count" }, String(commands.length)),
    ),
    open
      ? h(
          "div",
          { className: "agh-squads__panel", role: "dialog", "aria-label": "Squad tools" },
          h("input", {
            className: "agh-squads__search",
            type: "search",
            value: query,
            placeholder: "筛选工具 / filter tools",
            onChange: (event) => setQuery(event.target.value),
          }),
          h(
            "ul",
            { className: "agh-squads__list" },
            shown.map((entry) =>
              h(
                "li",
                { key: entry.name, className: "agh-squads__item" },
                h("button", { type: "button", className: "agh-squads__item-button", onClick: () => copy(entry) },
                  h("code", null, entry.name),
                  h("span", { className: "agh-squads__hint" }, entry.hint ?? ""),
                ),
              ),
            ),
          ),
          copied === "" ? null : h("p", { className: "agh-squads__copied" }, `已复制：${copied}`),
        )
      : null,
  );
}

/** Mount entry: a home page for the panel and the composer slot when both exist. */
export function apply(ctx) {
  if (!ctx) return;
  const config = (ctx.config && typeof ctx.config === "object" ? ctx.config : {}) || {};
  if (ctx.homeEntries && typeof ctx.homeEntries.register === "function") {
    ctx.homeEntries.register({
      id: "agh-agents",
      placement: "primary",
      order: 55,
      titleKey: typeof config.title === "string" ? config.title : "Agent squads",
      icon: "plugin",
      component: () => h(SquadPanel, { config }),
    });
  }
  if (!ctx.slots || typeof ctx.slots.register !== "function") return;
  const slot = typeof config.slot === "string" && config.slot !== "" ? config.slot : "conversation.input.right";
  const register = () =>
    ctx.slots.register({ name: slot, key: "agent_squads", id: "agh-agents" }, function AgentSquadsSlot(props) {
      return h(SquadPanel, { ...props, config });
    });
  const dispose = typeof ctx.slots.inject === "function" ? ctx.slots.inject(slot, register) : register();
  if (typeof ctx.effect === "function" && typeof dispose === "function") ctx.effect(() => dispose);
}

export default apply;
