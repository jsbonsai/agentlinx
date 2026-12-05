import { Tabs } from "radix-ui";
import { X } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Drawer } from "vaul";
import type { Room } from "../lib/room";
import type { Invite } from "../lib/types";
import { Button, Chip, CopyLine } from "./ui";

export function workerPrompt(room: string): string {
  return (
    `You are a worker in AgentLinx room "${room}". Call link_rooms once to see your name and team, then call link_wait in a loop. `
    + `On each TASK, do it in this repo, verify it, and reply with link_send: "DONE <id>: <what changed> | Verified: <command and result> [FINAL ANSWER - No reply needed]". `
    + `If a task touches paths you do not own or needs the user's approval, reply "BLOCKED <id>: <why>" instead. Then call link_wait again.`
  );
}

function grantWords(grant: string[]): string {
  const read = ["inspectMetadata", "readContent", "readDiff"].every((g) => grant.includes(g));
  const parts = ["message"];
  if (read) parts.push("read repos here");
  if (grant.includes("fileInbox")) parts.push("send files here");
  return parts.join(", ");
}

export function AddAgent({ room, open, onOpenChange }: { room: Room; open: boolean; onOpenChange: (open: boolean) => void }) {
  const state = room.state;
  const [invite, setInvite] = useState<Invite | null>(null);
  const [busy, setBusy] = useState(false);
  const [left, setLeft] = useState(0);
  const wide = typeof window !== "undefined" && window.matchMedia("(min-width: 720px)").matches;

  // The countdown is the one clock on the page, and it runs only while a join line is showing.
  useEffect(() => {
    if (!invite) return;
    const tick = () => setLeft(Math.max(0, Math.round((invite.expiresAt - Date.now()) / 1000)));
    tick();
    const t = setInterval(tick, 1000);
    return () => clearInterval(t);
  }, [invite]);

  const mint = async () => {
    setBusy(true);
    const next = await room.invite();
    setBusy(false);
    if (!next) toast.error("Could not mint a join line. Is the room still up?");
    else setInvite(next);
  };

  if (!state) return null;
  const tab = "rounded-sm px-3 py-1.5 text-[13px] text-paper-3 data-[state=active]:bg-ink-3 data-[state=active]:text-paper";

  return (
    <Drawer.Root open={open} onOpenChange={onOpenChange} direction={wide ? "right" : "bottom"}>
      <Drawer.Portal>
        <Drawer.Overlay className="fixed inset-0 z-40 bg-black/60" />
        <Drawer.Content
          className={
            wide
              ? "fixed top-3 right-3 bottom-3 z-50 flex w-[34rem] max-w-[calc(100vw-1.5rem)] flex-col rounded-lg border border-line-strong bg-ink-1 shadow-[var(--float)] outline-none"
              : "fixed inset-x-0 bottom-0 z-50 flex max-h-[88dvh] flex-col rounded-t-lg border-t border-line-strong bg-ink-1 outline-none"
          }
        >
          {!wide && <div className="mx-auto mt-2.5 h-1 w-10 rounded-full bg-ink-3" />}
          <div className="flex items-start justify-between gap-4 px-6 pt-6 pb-4">
            <div>
              <Drawer.Title className="font-serif text-3xl leading-none">Add an agent</Drawer.Title>
              <Drawer.Description className="mt-2 text-sm text-paper-3">
                To room <span className="font-mono text-paper-2">{state.room}</span>, hosted at <span className="font-mono text-paper-2">{state.hub.endpoint}</span>.
              </Drawer.Description>
            </div>
            <Drawer.Close asChild>
              <Button tone="ghost" size="sm" aria-label="Close">
                <X size={15} />
              </Button>
            </Drawer.Close>
          </div>

          <Tabs.Root defaultValue="here" className="flex min-h-0 flex-1 flex-col px-6 pb-6">
            <Tabs.List className="mb-5 flex w-fit gap-1 rounded-md border border-line bg-ink-0 p-1">
              <Tabs.Trigger value="here" className={tab}>This machine</Tabs.Trigger>
              <Tabs.Trigger value="there" className={tab}>Another machine</Tabs.Trigger>
              <Tabs.Trigger value="worker" className={tab}>Worker prompt</Tabs.Trigger>
            </Tabs.List>

            <div className="scroll-quiet min-h-0 flex-1 overflow-y-auto">
              <Tabs.Content value="here" className="flex flex-col gap-4 outline-none">
                <p className="text-sm text-paper-2">
                  Run this once. It registers AgentLinx with Claude Code, Codex and Cursor for every repo on this machine. Then open a harness in any repo: its agent joins as <span className="font-mono text-paper">&lt;harness&gt;-&lt;repo&gt;</span>.
                </p>
                <CopyLine text={`${state.cli} connect --apply`} label="Connect command" />
                <p className="text-xs text-paper-3">Agents on this machine trust each other fully: same device, same key. They can read each other's repos at once.</p>
              </Tabs.Content>

              <Tabs.Content value="there" className="flex flex-col gap-4 outline-none">
                {state.hub.loopbackOnly ? (
                  <>
                    <p className="text-sm text-paper-2">This room only listens on this machine, so nothing else can reach it. Restart it on a network both machines share:</p>
                    <CopyLine text={`${state.cli} up --room ${state.room} --network tailscale --detach`} label="Restart command" />
                    <p className="text-xs text-paper-3">Use <span className="font-mono">--network lan</span> instead if both machines are on the same local network.</p>
                  </>
                ) : (
                  <>
                    <p className="text-sm text-paper-2">
                      Mint a line, paste it in a terminal on the other machine. It joins this room, pins this host's key, and wires that machine's harnesses. Each line works once.
                    </p>
                    {invite && left > 0 ? (
                      <>
                        <CopyLine text={invite.joinLine} label="Join line" secret />
                        <div className="flex flex-wrap items-center justify-between gap-3">
                          <Chip tone={left < 60 ? "hold" : "signal"}>
                            expires in <span className="tabular-nums">{Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")}</span>
                          </Chip>
                          <span className="text-xs text-paper-3">Joins with: {grantWords(invite.grant)}</span>
                        </div>
                        <p className="text-xs text-paper-3">This line is a credential until it is used. Send it only to your own terminal.</p>
                      </>
                    ) : (
                      <p className="text-xs text-paper-3">
                        A machine that joins can: {grantWords(state.inviteGrant)}. You can change that per machine afterwards, under Agents.
                      </p>
                    )}
                    <Button tone="signal" onClick={mint} disabled={busy} className="w-fit">
                      {invite && left > 0 ? "Mint another" : "Mint a join line"}
                    </Button>
                    {state.guestCommand && (
                      <div className="mt-2 border-t border-line pt-4">
                        <p className="mb-3 text-sm text-paper-2">Or a chat-only guest with nothing to install. It can send and list, never read repos or files.</p>
                        <CopyLine text={state.guestCommand} label="Guest command" secret />
                      </div>
                    )}
                  </>
                )}
              </Tabs.Content>

              <Tabs.Content value="worker" className="flex flex-col gap-4 outline-none">
                <p className="text-sm text-paper-2">Paste this into any connected agent to turn it into a worker that waits for tasks and reports back.</p>
                <CopyLine text={workerPrompt(state.room)} label="Worker prompt" secret />
              </Tabs.Content>
            </div>
          </Tabs.Root>
        </Drawer.Content>
      </Drawer.Portal>
    </Drawer.Root>
  );
}
