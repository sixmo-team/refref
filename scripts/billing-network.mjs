import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const validId = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const validMembers = members => Array.isArray(members) && members.every(validId) && new Set(members).size === members.length;

export function validateBillingApproval(bridge) {
  if (!validId(bridge?.id) || Object.keys(bridge).length !== 2 || !validMembers(bridge.members) ||
      !bridge.members.length || bridge.members.length > 16)
    throw new Error("Invalid private billing bridge admission");
}

// The network identity comes from provisioning, never from a discovery by
// name. This is not a substitute for the VM firewall or API authorization.
export function checkedBillingBridge(network, id, members) {
  if (!validId(id) || network?.Id !== id || typeof network.Name !== "string" ||
      !/^refref-billing(?:-[a-f0-9-]{36})?$/.test(network.Name) ||
      network.Driver !== "bridge" || network.Scope !== "local" || network.Internal !== true ||
      network.Ingress !== false || network.EnableIPv6 !== false || network.ConfigOnly !== false ||
      !validMembers(members) || !network.Containers || typeof network.Containers !== "object" || Array.isArray(network.Containers) ||
      Object.keys(network.Containers).some(cid => !members.includes(cid)) ||
      members.some(cid => !Object.hasOwn(network.Containers, cid)))
    throw new Error("Unapproved billing bridge or unexpected member");
  return network.Name;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const [id, ...members] = process.argv.slice(2);
    const socket = process.env.REFREF_DB_TEST_SOCKET;
    if (!/^[a-f0-9]{64}$/.test(id ?? "") || process.env.REFREF_DB_TEST_VM !== "isolated" ||
        !/^\/run\/refref-test\/[a-z0-9-]+\.sock$/.test(socket ?? "")) throw new Error("Not an isolated engine");
    const [network] = JSON.parse(execFileSync("/usr/bin/docker", ["network", "inspect", id], {
      env: { DOCKER_HOST: `unix://${socket}`, HOME: "/nonexistent", PATH: "/usr/bin:/bin" },
      stdio: ["ignore", "pipe", "ignore"], timeout: 5000, encoding: "utf8",
    }));
    console.log(checkedBillingBridge(network, id, members));
  } catch {
    console.error("Billing network not admitted");
    process.exitCode = 1;
  }
}
