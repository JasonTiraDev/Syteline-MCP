import { completable } from '@modelcontextprotocol/server';
import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import type { SytelineClient } from './syteline/client.js';
import { lookupValues } from './syteline/ido.js';

const text = (body: string) => ({ messages: [{ role: 'user' as const, content: { type: 'text' as const, text: body } }] });

/**
 * Ready-made requests a user can pick from the client's prompt menu. Arguments
 * complete from live SyteLine data as the user types. They only read data.
 */
export function registerPrompts(server: McpServer, client: SytelineClient): void {
  server.registerPrompt(
    'customer_order_review',
    {
      title: 'Review a customer\'s open orders',
      description: 'Summarize a customer\'s open orders and lines: what is due, what is late, and what has shipped.',
      argsSchema: z.object({
        customer: completable(z.string().min(1).describe('Customer number (CustNum)'), (value) =>
          lookupValues(client, 'SLCustomers', 'CustNum', value, { alsoMatch: 'Name', rightJustified: true })
        )
      })
    },
    ({ customer }) =>
      text(
        [
          `Review the open orders for SyteLine customer ${customer}. Only read data; do not change anything.`,
          `1. Call syteline_customer_credit with customer "${customer}" for the customer, its credit position and what it owes.`,
          `2. Call syteline_late_orders with customer "${customer}" for what is past due, and again with daysAhead 14 for what falls due in the next two weeks.`,
          `3. For the open orders themselves, load SLCos with filter (CustNum = '${customer.trim().padStart(7)}' OR CustNum LIKE '% ${customer.trim()}') AND Stat = 'O', ordered by OrderDate DESC: CoNum, OrderDate, CustPo. CustNum is right-justified, hence the padding. Use syteline_order_status on any order worth a closer look.`,
          'Then give a short summary: orders and lines, what is due in the next two weeks, what is past due, and anything that looks stuck.'
        ].join('\n')
      )
  );

  server.registerPrompt(
    'item_snapshot',
    {
      title: 'Item snapshot',
      description: 'One-page view of an item: its setup, stock by warehouse, and open demand and supply.',
      argsSchema: z.object({
        item: completable(z.string().min(1).describe('Item number'), (value) =>
          lookupValues(client, 'SLItems', 'Item', value, { alsoMatch: 'Description' })
        )
      })
    },
    ({ item }) =>
      text(
        [
          `Give me a snapshot of SyteLine item ${item}. Only read data; do not change anything.`,
          `1. Call syteline_stock_check with item "${item}": stock by warehouse, open demand and supply, and when it goes short.`,
          `2. Load SLItems with filter Item = '${item}' for its setup: Description, UM, ProductCode, MatlType, PMTCode, CostType. Ask only for these; cost fields may be hidden by the server's policy.`,
          'Finish with whether stock covers the open demand, and when the next supply is due.'
        ].join('\n')
      )
  );
}
