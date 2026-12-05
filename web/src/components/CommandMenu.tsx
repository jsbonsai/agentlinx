import { Command } from "cmdk";
import { Check, ClipboardCopy, LayoutGrid, Plus, Ticket, UserCog } from "lucide-react";
import { toast } from "sonner";
import type { Room } from "../lib/room";
import { workerPrompt } from "./AddAgent";
import { copyText } from "./ui";

export function CommandMenu({
  room,
  open,
  onOpenChange,
  onAddAgent,
  layout,
  onLayout,
}: {
  room: Room;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAddAgent: () => void;
  layout: "open" | "bento";
  onLayout: (layout: "open" | "bento") => void;
}) {
  const state = room.state;
  if (!state) return null;
  const run = (fn: () => void | Promise<void>) => () => {
    onOpenChange(false);
    void fn();
  };
  return (
    <Command.Dialog
      open={open}
      onOpenChange={onOpenChange}
      label="Room commands"
      overlayClassName="fixed inset-0 z-40 bg-black/60"
      contentClassName="fixed top-[18vh] left-1/2 z-50 w-[34rem] max-w-[calc(100vw-2rem)] -translate-x-1/2 overflow-hidden rounded-lg border border-line-strong bg-ink-1 shadow-[var(--float)]"
    >
      <Command.Input placeholder="What do you want to do?" className="w-full border-b border-line bg-transparent px-4 py-3.5 text-[15px] text-paper outline-none placeholder:text-paper-4" />
      <Command.List className="scroll-quiet max-h-80 overflow-y-auto pb-2">
        <Command.Empty>Nothing matches that.</Command.Empty>
        {state.held.length > 0 && (
          <Command.Group heading="Waiting on you">
            {state.held.map((h) => (
              <Command.Item
                key={h.id}
                value={`release ${h.from} ${h.to}`}
                onSelect={run(async () => {
                  if (await room.release(h.id)) toast(`Released to ${h.to}`);
                })}
              >
                <Check size={15} className="text-hold" />
                Release {h.from} → {h.to}
              </Command.Item>
            ))}
          </Command.Group>
        )}
        <Command.Group heading="Room">
          <Command.Item value="add agent machine join" onSelect={run(onAddAgent)}>
            <Plus size={15} />
            Add an agent
          </Command.Item>
          {!state.hub.loopbackOnly && (
            <Command.Item
              value="mint join line copy ticket invite"
              onSelect={run(async () => {
                const invite = await room.invite();
                if (invite) await copyText(invite.joinLine, "Join line copied. It works once, for 5 minutes.");
                else toast.error("Could not mint a join line.");
              })}
            >
              <Ticket size={15} />
              Mint a join line and copy it
            </Command.Item>
          )}
          <Command.Item value="copy connect command this machine" onSelect={run(() => copyText(`${state.cli} connect --apply`, "Connect command copied"))}>
            <ClipboardCopy size={15} />
            Copy the connect command for this machine
          </Command.Item>
          <Command.Item value="copy worker prompt standby" onSelect={run(() => copyText(workerPrompt(state.room), "Worker prompt copied"))}>
            <UserCog size={15} />
            Copy the worker prompt
          </Command.Item>
        </Command.Group>
        <Command.Group heading="View">
          <Command.Item value="layout bento tiles grid open switch view" onSelect={run(() => onLayout(layout === "bento" ? "open" : "bento"))}>
            <LayoutGrid size={15} />
            Switch to the {layout === "bento" ? "open" : "bento"} layout
          </Command.Item>
        </Command.Group>
      </Command.List>
    </Command.Dialog>
  );
}
