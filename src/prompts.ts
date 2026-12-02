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
          lookupValues(client, 'SLCustomers', 'CustNum', value, { alsoMatch: 'Name' })
        )
      })
    },
    ({ customer }) =>
      text(
        [
          `Review the open orders for SyteLine customer ${customer}. Only read data; do not change anything.`,
          `1. Load the customer from SLCustomers (CustNum = '${customer}') for the name and contact.`,
          `2. Load its open order headers from SLCos, newest first.`,
          `3. Load the lines of those orders from SLCoitems.`,
          'If a property name is not accepted, check it with syteline_get_ido_info. Page with the bookmark rather than raising recordCap.',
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
          `1. SLItems (Item = '${item}'): description, unit of measure, product code, type, source and cost.`,
          '2. SLItemwhses: on-hand and allocated quantity per warehouse.',
          '3. Open customer order lines for it in SLCoitems, and open purchase order lines in SLPoitems.',
          'If a property name is not accepted, check it with syteline_get_ido_info.',
          'Finish with whether stock covers the open demand, and when the next supply is due.'
        ].join('\n')
      )
  );
}
