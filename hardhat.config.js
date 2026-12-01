import { defineConfig } from "hardhat/config";

export default defineConfig({
  solidity: "0.8.38",
  networks: {
    local: { type: "edr-simulated", chainType: "l1", chainId: 31337 },
    development: { type: "edr-simulated", chainType: "l1", chainId: 31337, mining: { auto: true, interval: 1000 } },
  },
});
