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
          `1. Load the customer from SLCustomers with filter CustNum = '${customer}' AND CustSeq = 0 (other sequences are ship-to addresses): Name, Contact_1, Phone_1.`,
          `2. Load its open orders from SLCos with filter CustNum = '${customer}' AND Stat = 'O', ordered by OrderDate DESC: CoNum, OrderDate, Stat, CustPo.`,
          `3. Load the open lines of those orders from SLCoitems (filter on CoNum, Stat = 'O'): CoNum, CoLine, Item, QtyOrdered, QtyShipped, DueDate, Stat.`,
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
          `1. SLItems with filter Item = '${item}': Description, UM, ProductCode, MatlType, PMTCode, CostType, CostMethod, UnitCost.`,
          `2. SLItemwhses with the same filter: Whse, QtyOnHand, QtyAllocCo.`,
          `3. Open demand: SLCoitems with Item = '${item}' AND Stat = 'O' (CoNum, CoLine, QtyOrdered, QtyShipped, DueDate). Open supply: SLPoitems with Item = '${item}' AND Stat = 'O' (PoNum, PoLine, QtyOrdered, QtyReceived, DueDate).`,
          'If a property name is not accepted, check it with syteline_get_ido_info.',
          'Finish with whether stock covers the open demand, and when the next supply is due.'
        ].join('\n')
      )
  );
}
