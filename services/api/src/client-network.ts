/** The network an address is on: the IPv4 address itself, or the IPv6 /64,
 *  written out in full first so one network has one name. */
export function clientNetwork(ip: string): string {
  const address = ip.trim().toLowerCase().split("%")[0] ?? "";
  if (!address.includes(":")) return address;
  // An IPv4 caller seen through an IPv6 socket is its IPv4 address.
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(address)?.[1];
  if (mapped) return mapped;
  const [head = "", tail] = address.split("::");
  const front = head ? head.split(":") : [];
  const back = tail ? tail.split(":") : [];
  const groups =
    tail === undefined
      ? front
      : [
          ...front,
          ...Array<string>(Math.max(0, 8 - front.length - back.length)).fill(
            "0",
          ),
          ...back,
        ];
  const first = groups
    .slice(0, 4)
    .map((group) => group.replace(/^0+(?=.)/, ""));
  while (first.length < 4) first.push("0");
  return `${first.join(":")}::`;
}
