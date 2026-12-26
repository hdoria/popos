// The agents fixed in a channel (setChannelMembers) and who reads a closed one (setChannelPeople), as a call changes
// them: who comes in and who goes out, over whoever is there when the server gets to it, so two people changing
// different ones both get what they asked, and whoever left meanwhile stays out. A call may bring the whole list
// instead, which leaves only those: the phones and the MCP server do it with the agents.
export interface AddRemove {
  add?: string[] | null | undefined;
  remove?: string[] | null | undefined;
}

// Who is there after `change`. `may`: whether this person may put that one there or take it out; any other stays as
// it is. One both coming in and going out stays.
export const afterChange = (
  current: string[],
  { add, remove }: AddRemove,
  may: (id: string) => boolean
): string[] => {
  const coming = new Set((add ?? []).filter((id) => may(id)));
  const going = new Set(
    (remove ?? []).filter((id) => may(id) && !coming.has(id))
  );
  return [...new Set([...current.filter((id) => !going.has(id)), ...coming])];
};
