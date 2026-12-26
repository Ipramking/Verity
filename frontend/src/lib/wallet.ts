"use client";

import { requestAccess, signTransaction, isConnected, getNetwork } from "@stellar/freighter-api";
import { NETWORK_PASSPHRASE, networkLabel } from "./config";
import {
  createWalletClient,
  DEFAULT_WALLET_TIMEOUTS,
  evaluateWalletChange as evaluateWalletChangeOn,
  WalletError,
  wrongNetworkMessage as wrongNetworkMessageOn,
  type FreighterApi,
  type WalletErrorCode,
  type WalletTimeouts,
  type WatchedWalletChange,
  type WatchedWalletEffect,
} from "./wallet-core";

export {
  createWalletClient,
  WalletError,
  type FreighterApi,
  type WalletErrorCode,
  type WalletTimeouts,
  type WatchedWalletChange,
  type WatchedWalletEffect,
};

/** What to tell people to switch Freighter to. */
const label = networkLabel(NETWORK_PASSPHRASE);
const WANTED_NETWORK = label === "Custom network" ? "the network this deployment uses" : label;

const freighter = createWalletClient(
  { isConnected, requestAccess, getNetwork, signTransaction },
  DEFAULT_WALLET_TIMEOUTS,
  WANTED_NETWORK
);

export const wrongNetworkMessage = (network?: string) => wrongNetworkMessageOn(network, WANTED_NETWORK);

export const evaluateWalletChange = (
  change: WatchedWalletChange,
  activeAccount: string,
  expectedPassphrase: string
) => evaluateWalletChangeOn(change, activeAccount, expectedPassphrase, WANTED_NETWORK);

export const assertWalletNetwork = freighter.assertWalletNetwork;
export const connectWallet = freighter.connectWallet;
export const signXdr = freighter.signXdr;
