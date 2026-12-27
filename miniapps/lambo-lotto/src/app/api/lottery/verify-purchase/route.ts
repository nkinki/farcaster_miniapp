// FÁJL: src/app/api/lottery/verify-purchase/route.ts

import { NextRequest, NextResponse } from 'next/server';
import { createPublicClient, http, fallback, decodeEventLog } from 'viem';
import { base } from 'viem/chains';
import { LOTTO_PAYMENT_ROUTER_ADDRESS, LOTTO_PAYMENT_ROUTER_ABI } from '@/abis/LottoPaymentRouter';
import pool from '../../../../lib/db';

// Szerver-oldali viem kliens a blokklánc ellenőrzéséhez
const publicClient = createPublicClient({
  chain: base,
  transport: fallback([
    http(process.env.BASE_RPC_URL || 'https://mainnet.base.org'),
    http('https://base.blockpi.network/v1/rpc/public'),
    http('https://base.llamarpc.com'),
    http('https://base-mainnet.public.blastapi.io')
  ]),
});

export async function POST(request: NextRequest) {
  const client = await pool.connect();

  try {
    const body = await request.json();
    const {
      txHash,
      fid,
      round_id,
      ticket_numbers,
      playerAddress
    } = body;

    // Részletes paraméter-ellenőrzés
    const missingParams = [];
    if (!txHash) missingParams.push('txHash');
    if (!fid) missingParams.push('fid');
    if (!round_id) missingParams.push('round_id');
    if (!ticket_numbers) missingParams.push('ticket_numbers');
    if (!Array.isArray(ticket_numbers)) missingParams.push('ticket_numbers (must be an array)');
    if (ticket_numbers && ticket_numbers.length === 0) missingParams.push('ticket_numbers (cannot be empty)');
    if (!playerAddress) missingParams.push('playerAddress');

    if (missingParams.length > 0) {
      console.error('Bad Request: Missing parameters', { missing: missingParams, received_body: body });
      return NextResponse.json({
        error: `Missing or invalid required parameters: ${missingParams.join(', ')}`
      }, { status: 400 });
    }

    // BIZTONSÁGI VALIDÁCIÓ: Ticket number range check
    if (!ticket_numbers.every((num: any) => Number.isInteger(num) && num >= 1 && num <= 100)) {
      console.error('Security: Invalid ticket number range', { ticket_numbers });
      return NextResponse.json({
        error: 'Invalid ticket number range. Must be integers between 1-100.'
      }, { status: 400 });
    }

    // BIZTONSÁGI VALIDÁCIÓ: Maximum 10 tickets per user
    if (ticket_numbers.length > 10) {
      console.error('Security: Too many tickets', { count: ticket_numbers.length });
      return NextResponse.json({
        error: 'Maximum 10 tickets per user per round.'
      }, { status: 400 });
    }

    // --- 1. SZERVER-OLDALI TRANZAKCIÓ ELLENŐRZÉS (JAVÍTVA) ---
    console.log(`[Verifier] Waiting for receipt for txHash: ${txHash}`);

    // Increased timeout to 60s for Base app compatibility
    // Base transactions may take longer to confirm than Farcaster miniapp
    let receipt;
    try {
      receipt = await publicClient.waitForTransactionReceipt({
        hash: txHash as `0x${string}`,
        timeout: 60_000, // Increased from 30s to 60s
        pollingInterval: 1_000 // Check every second
      });
    } catch (receiptError: any) {
      console.error(`[Verifier] Failed to get receipt for ${txHash}:`, receiptError.message);

      // If timeout, provide helpful message
      if (receiptError.name === 'TimeoutError' || receiptError.message?.includes('timeout')) {
        return NextResponse.json({
          error: 'Transaction is taking longer than expected to confirm. Please wait a moment and try refreshing. Your purchase is likely processing.',
          txHash
        }, { status: 408 });
      }

      throw receiptError; // Re-throw for general error handler
    }

    // A waitForTransactionReceipt hibát dob, ha nem találja, így a sikeres eset után folytatódhat a kód.
    if (receipt.status !== 'success') {
      console.error(`[Verifier] Transaction failed on-chain. Status: ${receipt.status}`);
      return NextResponse.json({ error: 'On-chain transaction failed.', details: `Status: ${receipt.status}` }, { status: 400 });
    }

    // ACCOUNT ABSTRACTION SUPPORT (Base app uses ERC-4337)
    // For AA transactions, receipt.to is the Entry Point (0x5ff137d4b0fdcd49dca30c7cf57e578a026d2789)
    // We need to check if the LottoPaymentRouter was called in the logs
    const isDirectCall = receipt.to?.toLowerCase() === LOTTO_PAYMENT_ROUTER_ADDRESS.toLowerCase();
    const isAACall = receipt.logs?.some(log =>
      log.address?.toLowerCase() === LOTTO_PAYMENT_ROUTER_ADDRESS.toLowerCase()
    );

    if (!isDirectCall && !isAACall) {
      console.error(`[Verifier] LottoPaymentRouter not found in transaction. Receipt.to: ${receipt.to}, Logs checked: ${receipt.logs?.length || 0}`);
      return NextResponse.json({
        error: 'Transaction did not interact with the Lotto Payment Router contract.'
      }, { status: 400 });
    }

    console.log(`[Verifier] Contract interaction verified (${isDirectCall ? 'Direct' : 'Account Abstraction'})`);

    // --- NEW: DECODE EVENTS TO PREVENT SPOOFING ---
    const ticketEvents = receipt.logs
      .filter(log => log.address?.toLowerCase() === LOTTO_PAYMENT_ROUTER_ADDRESS.toLowerCase())
      .map(log => {
        try {
          return decodeEventLog({
            abi: LOTTO_PAYMENT_ROUTER_ABI,
            data: log.data,
            topics: log.topics
          });
        } catch {
          return null;
        }
      })
      .filter(event => event?.eventName === 'TicketPurchased');

    if (ticketEvents.length === 0) {
      console.error(`[Verifier] No TicketPurchased events found in tx ${txHash}`);
      return NextResponse.json({ error: 'No ticket was purchased in this transaction.' }, { status: 400 });
    }

    if (ticket_numbers.length !== ticketEvents.length) {
      console.error(`[Verifier] Security Spoofing Attempt! Claimed ${ticket_numbers.length} tickets, but paid for ${ticketEvents.length} tickets in tx ${txHash}`);
      return NextResponse.json({ error: 'Mismatch between claimed tickets and actual purchased tickets' }, { status: 400 });
    }

    // For direct calls, verify the sender matches
    // For AA calls, skip this check as the sender is the smart wallet, not the user's EOA
    if (isDirectCall && receipt.from?.toLowerCase() !== playerAddress.toLowerCase()) {
      console.error(`[Verifier] Address mismatch. Expected: ${playerAddress}, Got: ${receipt.from}`);
      return NextResponse.json({ error: 'Transaction sender does not match the player address.' }, { status: 403 });
    }

    console.log(`[Verifier] Verification successful for txHash: ${txHash}`);

    // --- 2. KUMULATÍV LIMIT ELLENŐRZÉS (max 10 jegy / felhasználó / kör) ---
    const existingCountRes = await client.query(
      `SELECT COUNT(*) AS ticket_count FROM lottery_tickets WHERE draw_id = $1 AND player_fid = $2`,
      [round_id, fid]
    );
    const currentUserTickets = parseInt(existingCountRes.rows[0]?.ticket_count ?? '0', 10);
    if (currentUserTickets + ticket_numbers.length > 10) {
      return NextResponse.json(
        { error: `You already have ${currentUserTickets} tickets in this round. Maximum 10 tickets per user per round.` },
        { status: 400 }
      );
    }

    // --- 3. ADATBÁZISBA ÍRÁS ---
    await client.query('BEGIN');

    const existingTx = await client.query('SELECT id FROM lottery_tickets WHERE transaction_hash = $1', [txHash]);
    if (existingTx.rows.length > 0) {
      await client.query('ROLLBACK');
      console.log(`[Verifier] Transaction ${txHash} already processed.`);
      return NextResponse.json({ success: true, message: 'Purchase was already registered.' });
    }

    console.log(`[Verifier] Registering ${ticket_numbers.length} tickets for round ${round_id}`);
    for (const number of ticket_numbers) {
      // JAVÍTVA: A "number" oszlopnév idézőjelek közé került, mert az SQL-ben foglalt kulcsszó.
      await client.query(
        `INSERT INTO lottery_tickets (draw_id, player_fid, "number", transaction_hash, player_address, purchased_at, purchase_price)
         VALUES ($1, $2, $3, $4, $5, NOW(), 100000)`,
        [round_id, fid, number, txHash, playerAddress]
      );
    }

    await client.query(`UPDATE lottery_draws SET total_tickets = COALESCE(total_tickets, 0) + $2 WHERE id = $1`, [round_id, ticket_numbers.length]); await client.query(`UPDATE lottery_stats SET total_tickets = COALESCE(total_tickets, 0) + $1, total_jackpot = (SELECT COALESCE(jackpot, 0) + COALESCE((SELECT SUM(purchase_price) FROM lottery_tickets WHERE draw_id = $2), 0) * 0.7 FROM lottery_draws WHERE id = $2), updated_at = NOW() WHERE id = 1`, [ticket_numbers.length, round_id]); await client.query('COMMIT');
    console.log(`[Verifier] Successfully committed tickets for txHash: ${txHash}`);

    return NextResponse.json({ success: true, message: 'Tickets successfully verified and registered.' });

  } catch (error: any) {
    await client.query('ROLLBACK').catch(rollbackError => console.error('Rollback failed:', rollbackError));
    console.error('[Verifier] API Error:', error);

    // Külön hibakezelés az időtúllépésre
    if (error.name === 'TimeoutError') {
      return NextResponse.json({ error: 'Transaction verification timed out. It might still be processing. Please check back later.' }, { status: 408 });
    }

    return NextResponse.json({ error: 'Internal server error during transaction verification.', details: error.message }, { status: 500 });
  } finally {
    client.release();
  }
}
