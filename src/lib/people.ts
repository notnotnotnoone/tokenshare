// Who you share with: the people in a squad, what goes each way, and anyone you only swap codes with.
import type { CSSProperties } from "react";
import type { DashboardSnapshot, Grant, Offer, PlanLeft, Squad, SquadChoice } from "../types";
import { durationText, friendColor, joinNames, shareText, WINDOW_SECS, type Borrowed, type Friend } from "./model";

export interface Person {
  key: string;
  /** Null for someone you only know through codes. */
  peerId: string | null;
  /** Told apart from others with the same name, like "Sam (2)". */
  name: string;
  /** Null when there is no telling. */
  online: boolean | null;
  color: CSSProperties;
  /** What they share with you. */
  gives: Borrowed[];
  /** What you share with them, without what everyone draws from. */
  gets: Friend[];
  /** What they have left on their own plans, if they said. */
  plans: PlanLeft[];
  plansAt: number | null;
}

const others = (squad: Squad, nodeId: string) => squad.members.filter((member) => member.peerId !== nodeId);

/** Its own name, or the names of the people in it. */
export function squadTitle(squad: Squad, nodeId: string): string {
  if (squad.name) return squad.name;
  const names = others(squad, nodeId).map((member) => member.name);
  if (!names.length) return "New squad";
  return names.length > 3 ? `${names.slice(0, 2).join(", ")} and ${names.length - 2} more` : joinNames(names);
}

export const squadKind = (squad: Squad) => (squad.members.length < 2 ? "Just you" : squad.members.length === 2 ? "Duo" : "Squad");

/** Everyone else in a squad, in the order they are listed. */
export function peopleIn(data: DashboardSnapshot, squad: Squad, friends: Friend[], borrowed: Borrowed[]): Person[] {
  const members = others(squad, data.nodeId);
  const gives = new Map(members.map((m) => [m.peerId, borrowed.filter((b) => b.source.ticket.lenderNodeId === m.peerId)]));
  // T3 Code may already call one of them "Sam (2)". Both have to mean the same Sam.
  const known = new Map(members.map((m) => [m.peerId, gives.get(m.peerId)!.find((b) => b.source.direct)?.name ?? null]));
  const taken = new Set([...known.values()].filter((name) => name !== null));
  return members.map((member) => {
    let name = known.get(member.peerId) ?? null;
    if (name === null) {
      name = member.name;
      for (let n = 2; taken.has(name); n++) name = `${member.name} (${n})`;
      taken.add(name);
    }
    return {
      key: member.peerId,
      peerId: member.peerId,
      name,
      online: member.online,
      color: friendColor(member.name),
      plans: member.plans ?? [],
      plansAt: member.plansAt ? Date.parse(member.plansAt) : null,
      gives: gives.get(member.peerId)!,
      gets: friends.filter((f) => f.to && !f.everyone && f.to[0]?.peerId === member.peerId && !f.revoked),
    };
  });
}

/** What everyone in a squad draws from together. */
export const forEveryone = (squad: Squad, friends: Friend[]) => friends.filter((f) => f.everyone && f.squadId === squad.id && !f.revoked);

/** People who only have a code of yours, or gave you one, without a squad in common. */
export function outsiders(data: DashboardSnapshot, friends: Friend[], borrowed: Borrowed[]): Person[] {
  const inSquads = new Set(data.squads.flatMap((squad) => squad.members.map((member) => member.peerId)));
  const people = new Map<string, Person>();
  const find = (name: string) => {
    const key = `code:${name.trim().toLowerCase()}`;
    const person = people.get(key) ?? { key, peerId: null, name, online: null, color: friendColor(name), gives: [], gets: [], plans: [], plansAt: null };
    people.set(key, person);
    return person;
  };
  for (const b of borrowed) if (!inSquads.has(b.source.ticket.lenderNodeId)) find(b.name).gives.push(b);
  for (const f of friends) if (!f.to && !f.revoked) find(f.name).gets.push(f);
  return [...people.values()];
}

export const canTake = ({ standing }: SquadChoice["people"][number]) => standing === "ready" || standing === "busy";

/** Who gets the next chat from a "Squad" entry, or null when nobody can take one. */
export const nextUp = ({ people }: SquadChoice) => people.find(canTake) ?? null;

/** Why a share hasn't started, or null once someone can use it. */
export function waitingText(friend: Pick<Friend, "to">): string | null {
  const { to } = friend;
  if (!to || to.some((one) => one.answer === "accepted")) return null;
  if (to.length > 1) {
    if (to.every((one) => one.answer === "declined")) return "Everyone said no";
    if (to.every((one) => one.answer === "outdated")) return "They need to update TokenShare";
    return "Nobody has accepted yet";
  }
  const [{ answer, name }] = to;
  if (answer === "waiting") return `Sends when ${name} is online`;
  if (answer === "asked") return `Waiting for ${name} to accept`;
  return answer === "declined" ? `${name} said no` : `${name} needs to update TokenShare`;
}

/** What happened to a share you just sent. */
export function sentText(grants: Grant[]): string {
  const to = grants[0]?.direct?.to ?? [];
  if (to.length > 1) return "Sent. Each of them can accept it.";
  const [one] = to;
  if (!one) return "Sent.";
  if (one.answer === "accepted") return `Sent. ${one.name} can use it now.`;
  if (one.answer === "asked") return `Sent. ${one.name} has to accept it first.`;
  if (one.answer === "outdated") return `${one.name} has to update TokenShare before this can reach them.`;
  return `${one.name} isn't online. It sends by itself once they are.`;
}

/** "20% of every 5-hour limit, for 7 days". */
export function offerText({ policy, startSecs }: Offer): string {
  const once = !!policy.planShare && !!startSecs && startSecs <= WINDOW_SECS[policy.planShare.window];
  const amount = shareText(policy, once);
  return startSecs ? `${amount}, for ${durationText(startSecs)}` : amount;
}
