import hre from "hardhat";
import { BrowserProvider } from "ethers";
export { artifact } from "../../server/chain.mjs";

export async function connect() {
  const connection = await hre.network.create("local");
  const rpc = new BrowserProvider(connection.provider, undefined, { cacheTimeout: -1 });
  const [admin, author, a, b, oracle] = await Promise.all([0, 1, 2, 3, 4].map(index => rpc.getSigner(index)));
  return { rpc, admin, author, a, b, oracle, close: () => connection.close() };
}
