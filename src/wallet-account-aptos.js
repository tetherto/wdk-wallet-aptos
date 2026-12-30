// Copyright 2024 Tether Operations Limited
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

'use strict'

import { ed25519 } from '@noble/curves/ed25519'
import { bytesToHex } from '@noble/hashes/utils'

import HDKey from 'micro-key-producer/slip10.js'

import * as bip39 from 'bip39'

// eslint-disable-next-line camelcase
import { sodium_memzero } from 'sodium-universal'

import { MaximumFeeExceededError } from '@tetherto/wdk-wallet'

import WalletAccountReadOnlyAptos, { deriveAddress } from './wallet-account-read-only-aptos.js'
import { encodeRawTransaction, buildSigningMessage } from './transaction.js'

/** @typedef {import('@tetherto/wdk-wallet').IWalletAccount} IWalletAccount */
/** @typedef {import('@tetherto/wdk-wallet').KeyPair} KeyPair */
/** @typedef {import('@tetherto/wdk-wallet').TransactionResult} TransactionResult */
/** @typedef {import('@tetherto/wdk-wallet').TransferOptions} TransferOptions */
/** @typedef {import('@tetherto/wdk-wallet').TransferResult} TransferResult */

/** @typedef {import('./wallet-account-read-only-aptos.js').AptosTransaction} AptosTransaction */
/** @typedef {import('./wallet-account-read-only-aptos.js').AptosWalletConfig} AptosWalletConfig */
/** @typedef {import('./wallet-account-read-only-aptos.js').EntryFunctionPayload} EntryFunctionPayload */

/**
 * @typedef {Object} TransactionGasParams
 * @property {bigint} maxGasAmount - The maximum gas units.
 * @property {bigint} gasUnitPrice - The gas unit price (in octas).
 */

/**
 * A signed transaction in the JSON form accepted by the Aptos REST API.
 *
 * @typedef {Object} SignedTransaction
 * @property {string} sender - The sender's address.
 * @property {string} sequence_number - The sender's sequence number.
 * @property {string} max_gas_amount - The maximum gas units.
 * @property {string} gas_unit_price - The gas unit price (in octas).
 * @property {string} expiration_timestamp_secs - The expiration timestamp (in seconds).
 * @property {EntryFunctionPayload & { type: string }} payload - The entry function payload.
 * @property {{ type: string, public_key: string, signature: string }} signature - The Ed25519 signature.
 */

/**
 * A signed transaction paired with its estimated fee.
 *
 * @typedef {Object} SignedTransactionResult
 * @property {SignedTransaction} signedTransaction - The signed transaction, ready to submit.
 * @property {bigint} fee - The estimated fee in octas.
 */

// The SLIP-0044 coin-type prefix for Aptos. All path segments must be
// hardened: SLIP-0010 ed25519 derivation does not support non-hardened
// children.
const APTOS_DERIVATION_PATH_PREFIX = "m/44'/637'"

// The buffer multiplier applied to a simulated `gas_used` to set the
// transaction's `max_gas_amount`, accommodating minor on-chain state changes
// between simulation and submission.
const MAX_GAS_BUFFER = 2n

// The fallback `max_gas_amount` used when a simulation reports zero gas usage
// (e.g. for an account that cannot cover the fee).
const DEFAULT_MAX_GAS_AMOUNT = 100000n

/**
 * Asserts that a user-supplied derivation path is exactly three hardened
 * index segments (the module prepends m/44'/637', so a spec-compliant Aptos
 * path leaves three segments).
 *
 * @param {string} path - The derivation path.
 * @throws {Error} If the path does not have exactly three hardened index segments.
 */
function assertFullHardenedPath (path) {
  const segments = path.split('/')

  // The module prepends m/44'/637', so a spec-compliant Aptos path
  // (m/44'/637'/account'/change'/address') leaves exactly three user segments.
  if (segments.length !== 3) {
    throw new Error("In Aptos, the derivation path must have exactly three hardened segments (e.g. \"0'/0'/0'\").")
  }

  // Each segment must be a hardened index.
  const isValid = segments.every((segment) => /^\d+'$/.test(segment))

  if (!isValid) {
    throw new Error('In Aptos, every child path in a derivation path must be a hardened index.')
  }
}

/**
 * Zeroes a key-material buffer in place, if present.
 *
 * @param {Uint8Array} [bytes] - The buffer to wipe.
 */
function wipe (bytes) {
  if (bytes) {
    sodium_memzero(bytes)
  }
}

/**
 * Derives an HD node along the given path, wiping every node it leaves behind, including the
 * starting one, also when a step throws.
 *
 * @param {HDKey} node - The master node.
 * @param {string} path - The absolute derivation path (e.g. "m/44'/637'/0'/0'/0'").
 * @returns {HDKey} The HD node at the end of the path.
 */
function deriveAndScrub (node, path) {
  for (const segment of path.split('/').slice(1)) {
    let child

    try {
      child = node.derive(`m/${segment}`, true)
    } finally {
      wipe(node.privateKey)
      wipe(node.chainCode)
    }

    node = child
  }

  return node
}

/**
 * Normalizes a BIP 0032 derivation path.
 *
 * @internal
 * @param {string} path - A BIP 0032 derivation path.
 * @returns {string} The resulting normalization.
 * @throws {Error} If the path does not have exactly three hardened index segments.
 */
export function normalizeDerivationPath (path) {
  assertFullHardenedPath(path)

  // Removes leading zeros from each segment:
  return path.split('/')
    .map(segment => segment === 'm' ? segment : `${+segment.slice(0, -1)}'`)
    .join('/')
}

/**
 * Full-featured Aptos wallet account implementation with signing capabilities.
 *
 * @implements {IWalletAccount}
 */
export default class WalletAccountAptos extends WalletAccountReadOnlyAptos {
  /**
   * Creates a new aptos wallet account.
   *
   * @param {string | Uint8Array} seed - The wallet's [BIP-39](https://github.com/bitcoin/bips/blob/master/bip-0039.mediawiki) seed (mnemonic phrase or raw seed bytes).
   * @param {string} path - The derivation path (e.g. "0'/0'/0'").
   * @param {AptosWalletConfig} [config] - The configuration object.
   */
  constructor (seed, path, config = {}) {
    // Work on our own copy of the seed so we can wipe it freely without
    // touching the caller's buffer: mutating a caller-supplied Uint8Array
    // could cause unexpected behavior on their side.
    let ownedSeed
    if (typeof seed === 'string') {
      if (!bip39.validateMnemonic(seed)) {
        throw new Error('The seed phrase is invalid.')
      }

      ownedSeed = bip39.mnemonicToSeedSync(seed)
    } else {
      ownedSeed = Uint8Array.from(seed)
    }

    let fullPath, node

    try {
      fullPath = `${APTOS_DERIVATION_PATH_PREFIX}/${normalizeDerivationPath(path)}`
      node = deriveAndScrub(HDKey.fromMasterSeed(ownedSeed), fullPath)
    } finally {
      wipe(ownedSeed)
    }

    // Only the account key is kept, and it's wiped on dispose().
    wipe(node.chainCode)

    const { privateKey } = node
    const publicKey = ed25519.getPublicKey(privateKey)
    const address = deriveAddress(publicKey)

    super(address, config, publicKey)

    /**
     * The wallet account configuration.
     *
     * @protected
     * @type {AptosWalletConfig}
     */
    this._config = config

    /** @private */
    this._path = fullPath

    /**
     * The raw Ed25519 private key (32 bytes), or undefined once disposed.
     *
     * @private
     * @type {Uint8Array | undefined}
     */
    this._privateKey = privateKey
  }

  /**
   * The derivation path of this account.
   *
   * @type {string}
   */
  get path () {
    return this._path
  }

  /**
   * The account's key pair.
   *
   * @type {KeyPair}
   */
  get keyPair () {
    return {
      publicKey: this._publicKey,
      privateKey: this._privateKey
    }
  }

  /**
   * Signs a message.
   *
   * @param {string} message - The message to sign.
   * @returns {Promise<string>} The message's signature (hex).
   */
  async sign (message) {
    if (!this._privateKey) {
      throw new Error('The wallet account has been disposed.')
    }

    const signature = ed25519.sign(new TextEncoder().encode(message), this._privateKey)

    return bytesToHex(signature)
  }

  /**
   * Signs a native APT transfer without broadcasting it. Offline signing of
   * fungible-asset (token) transfers is not supported; use {@link transfer}
   * for tokens.
   *
   * @param {AptosTransaction} tx - The native APT transaction to sign.
   * @returns {Promise<SignedTransaction>} The signed transaction (JSON form, ready to submit).
   * @throws {MaximumFeeExceededError} If the transaction's cost exceeds the maximum transaction fee option.
   */
  async signTransaction (tx) {
    if (!this._privateKey) {
      throw new Error('The wallet account has been disposed.')
    }

    if (!this._rpc) {
      throw new Error('The wallet must be connected to a provider to sign transactions.')
    }

    const { signedTransaction } = await this._buildSignedTransaction(this._buildNativeTransferPayload(tx.to, tx.value), this._config.transactionMaxFee, 'transaction')

    return signedTransaction
  }

  /**
   * Sends a transaction.
   *
   * @param {AptosTransaction} tx - The transaction.
   * @returns {Promise<TransactionResult>} The transaction's result.
   * @throws {MaximumFeeExceededError} If the transaction's cost exceeds the maximum transaction fee option.
   */
  async sendTransaction (tx) {
    if (!this._privateKey) {
      throw new Error('The wallet account has been disposed.')
    }

    if (!this._rpc) {
      throw new Error('The wallet must be connected to a provider to send transactions.')
    }

    return this._submit(this._buildNativeTransferPayload(tx.to, tx.value), this._config.transactionMaxFee, 'transaction')
  }

  /**
   * Transfers a fungible asset to another address.
   *
   * @param {TransferOptions} options - The transfer's options.
   * @returns {Promise<TransferResult>} The transfer's result.
   * @throws {MaximumFeeExceededError} If the transfer's cost exceeds the maximum transfer fee option.
   */
  async transfer (options) {
    if (!this._privateKey) {
      throw new Error('The wallet account has been disposed.')
    }

    if (!this._rpc) {
      throw new Error('The wallet must be connected to a provider to transfer tokens.')
    }

    const payload = this._buildFungibleAssetTransferPayload(options.token, options.recipient, options.amount)

    return this._submit(payload, this._config.transferMaxFee, 'transfer')
  }

  /**
   * Returns a read-only copy of the account.
   *
   * @returns {Promise<WalletAccountReadOnlyAptos>} The read-only account.
   */
  async toReadOnlyAccount () {
    const address = await this.getAddress()

    return new WalletAccountReadOnlyAptos(address, { ...this._config, provider: this._rpc }, this._publicKey)
  }

  /**
   * Disposes the wallet account, erasing the private key from the memory.
   */
  dispose () {
    if (this._privateKey) {
      sodium_memzero(this._privateKey)
    }

    this._privateKey = undefined
  }

  /**
   * Signs a payload descriptor into a submittable transaction (JSON form),
   * using the supplied gas parameters.
   *
   * @private
   * @param {EntryFunctionPayload} payload - The payload descriptor.
   * @param {TransactionGasParams} gas - The gas parameters.
   * @returns {Promise<SignedTransaction>} The signed transaction (JSON form).
   */
  async _signPayload (payload, { maxGasAmount, gasUnitPrice }) {
    const sender = await this.getAddress()
    const [sequenceNumber, chainId] = await Promise.all([
      this._getSequenceNumber(sender),
      this._getChainId()
    ])

    const expiration = BigInt(this._expirationTimestamp())

    const rawTransaction = encodeRawTransaction({
      sender,
      sequenceNumber,
      payload: this._encodePayloadBcs(payload),
      maxGasAmount,
      gasUnitPrice,
      expirationTimestampSecs: expiration,
      chainId
    })

    const signature = ed25519.sign(buildSigningMessage(rawTransaction), this._privateKey)

    return {
      sender,
      sequence_number: sequenceNumber.toString(),
      max_gas_amount: maxGasAmount.toString(),
      gas_unit_price: gasUnitPrice.toString(),
      expiration_timestamp_secs: expiration.toString(),
      payload: { type: 'entry_function_payload', ...payload },
      signature: {
        type: 'ed25519_signature',
        public_key: `0x${bytesToHex(this._publicKey)}`,
        signature: `0x${bytesToHex(signature)}`
      }
    }
  }

  /**
   * Simulates a payload once and signs it, deriving `max_gas_amount` from the
   * simulated usage (with a safety buffer) and `gas_unit_price` from the same
   * simulation. Optionally enforces a maximum fee.
   *
   * @private
   * @param {EntryFunctionPayload} payload - The payload descriptor.
   * @param {number | bigint} [maxFee] - The maximum allowed fee in octas.
   * @param {'transaction' | 'transfer'} operation - The operation, used in the error message.
   * @returns {Promise<SignedTransactionResult>} The signed transaction and its estimated fee.
   * @throws {MaximumFeeExceededError} If the estimated fee exceeds the maximum fee.
   */
  async _buildSignedTransaction (payload, maxFee, operation) {
    const simulation = await this._simulate(payload)
    const gasUsed = BigInt(simulation.gas_used)
    const gasUnitPrice = BigInt(simulation.gas_unit_price)
    const fee = gasUsed * gasUnitPrice

    if (maxFee !== undefined && fee > BigInt(maxFee)) {
      throw new MaximumFeeExceededError(`Exceeded maximum fee cost for ${operation} operation.`)
    }

    let maxGasAmount = gasUsed > 0n ? gasUsed * MAX_GAS_BUFFER : DEFAULT_MAX_GAS_AMOUNT

    // The buffered max_gas_amount could let the on-chain fee reach
    // maxGasAmount * gasUnitPrice, which may exceed maxFee even though the
    // simulated fee did not. When a maxFee is set, cap max_gas_amount so the
    // worst-case fee cannot exceed it.
    if (maxFee !== undefined && gasUnitPrice > 0n) {
      const maxGasForFee = BigInt(maxFee) / gasUnitPrice
      if (maxGasForFee < maxGasAmount) {
        maxGasAmount = maxGasForFee
      }
    }

    const signedTransaction = await this._signPayload(payload, { maxGasAmount, gasUnitPrice })

    return { signedTransaction, fee }
  }

  /**
   * Signs and submits a transaction for a payload descriptor.
   *
   * @private
   * @param {EntryFunctionPayload} payload - The payload descriptor.
   * @param {number | bigint} [maxFee] - The maximum allowed fee in octas.
   * @param {'transaction' | 'transfer'} operation - The operation, used in the error message.
   * @returns {Promise<TransactionResult>} The transaction's result.
   */
  async _submit (payload, maxFee, operation) {
    const { signedTransaction, fee } = await this._buildSignedTransaction(payload, maxFee, operation)
    const { hash } = await this._rpc.submitTransaction(signedTransaction)

    return { hash, fee }
  }
}
