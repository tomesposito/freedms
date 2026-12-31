/** LOCAL TEST DOUBLE ONLY. Used by local development and offline evals, never by Lambda or provider selection. */
import type { AssistantMessage, AssistantProvider, PhotoPrepImageEditor } from './assistant-provider.js';
export function localHelpReply([article]: {slug?: string; section: string; url: string}[]) {
  if (!article) return 'No help article covers that yet. Would you like me to file a request for an article in Ideas?';
  // Quote ordered steps without the surrounding examples or receipt text.
  const steps = article.section.match(/^\d+\. .+$/gm);
  const offer = article.slug === 'equity-mining' && /Draft outreach/i.test(article.section)
    ? 'I can draft outreach for you. Tell me which customer.\n\n' : '';
  return (steps ? steps.join('\n') : article.section) + '\n\n' + offer + article.url;
}
export class LocalAssistantProvider implements AssistantProvider {
  configured = true;
  readonly photoPrepImageEditor: PhotoPrepImageEditor = {
    configured: true,
    source: 'stub',
    async replaceBackground(jpeg, signal) {
      signal.throwIfAborted();
      return jpeg;
    },
  };
  async converse(messages: AssistantMessage[]): Promise<AssistantMessage> {
    const last = messages.at(-1)?.content ?? [];
    if (last[0]?.text?.startsWith('Photo prep observations.') && last.some(block => block.image)) {
      return {role: 'assistant', content: [{text: JSON.stringify({label: 'exterior', coverScore: 80, visible: 'Exterior shown'})}]};
    }
    // #239 website copy drafting: build grounded copy from the fact set only.
    if (last[0]?.text?.startsWith('Write a home page hero.') || last[0]?.text?.startsWith('Write an About page body') || last[0]?.text?.startsWith('Write the body of a local page')) {
      const facts = JSON.parse(last[0].text.split('Fact set (the only facts you may use): ').at(-1)!);
      const where = facts.city ? ` in ${facts.city}` : '';
      if (last[0].text.startsWith('Write a home page hero.')) {
        return {role: 'assistant', content: [{text: `Used cars${where}, priced plainly.\n${facts.storeName} has ${facts.vehicleCount} vehicle${facts.vehicleCount === 1 ? '' : 's'} on the lot today${facts.makes.length ? `: ${facts.makes.join(', ')}` : ''}. Every car on this page is at the price shown.`}]};
      }
      if (last[0].text.startsWith('Write the body of a local page')) {
        const place = facts.state ? `${facts.city}, ${facts.state}` : facts.city;
        const money = (cents: number) => `$${Math.round(cents / 100).toLocaleString('en-US')}`;
        const range = facts.priceMinCents !== null && facts.priceMaxCents !== null ? `, from ${money(facts.priceMinCents)} to ${money(facts.priceMaxCents)}` : '';
        return {role: 'assistant', content: [{text: `${facts.storeName} sells used cars in ${place}.\n\n${facts.vehicleCount} vehicle${facts.vehicleCount === 1 ? ' is' : 's are'} on the lot today${range}${facts.makes.length ? `, including ${facts.makes.join(', ')}` : ''}. Prices come straight from the store's own records — a car that sells comes off this page.`}]};
      }
      return {role: 'assistant', content: [{text: `${facts.aboutNote || `${facts.storeName} sells used cars${where}.`}\n\nWe stock ${facts.vehicleCount} vehicle${facts.vehicleCount === 1 ? '' : 's'} today${facts.makes.length ? `, including ${facts.makes.join(' and ')}` : ''}. Browse the live inventory or contact us to plan a visit.`}]};
    }
    // #240 vehicle description drafting: grounded text from the fact set.
    if (last[0]?.text?.startsWith('Write a listing description for one vehicle')) {
      const facts = JSON.parse(last[0].text.split('Fact set (the only facts you may use): ').at(-1)!);
      const name = [facts.year, facts.make, facts.model, facts.trim].filter(Boolean).join(' ');
      const miles = facts.mileage === null ? 'Mileage is not listed, so ask us' : `${facts.mileage.toLocaleString('en-US')} miles`;
      return {role: 'assistant', content: [{text: `${name}, stock ${facts.stockNumber}. ${miles}, priced at ${facts.listPrice}. See it on our lot today.`}]};
    }
    if (last[0]?.text?.startsWith('Photo prep description.')) {
      const {year, make, model, trim} = JSON.parse(last[0].text.split('Data: ').at(-1)!);
      return {role: 'assistant', content: [{text: [year, make, model, trim].filter(Boolean).join(' ')}]};
    }
    // #207 website chat: the leading context block carries the marker.
    const isSiteChat = messages.some(message => message.content?.some(block => block.text?.startsWith('Website chat.')));
    if (isSiteChat) {
      const siteResult = last.find(block => block.toolResult)?.toolResult;
      if (siteResult) {
        if (siteResult.status === 'error') return {role: 'assistant', content: [{text: 'Local test double: the lookup failed.'}]};
        try {
          const data = JSON.parse(siteResult.content?.[0]?.text ?? '{}');
          if (Array.isArray(data.vehicles)) {
            if (!data.vehicles.length) return {role: 'assistant', content: [{text: 'I could not find that in our live inventory. I can take your name and a number, and the store will help you.'}]};
            const v = data.vehicles[0];
            return {role: 'assistant', content: [{text: `Local test double: the ${v.name} is available at ${v.price}${v.mileage === null ? '' : ` with ${Number(v.mileage).toLocaleString('en-US')} miles`} (stock ${v.stockNumber}).`}]};
          }
          if (data.storeName) return {role: 'assistant', content: [{text: `Local test double: ${data.storeName} — hours: ${data.hours || 'call for current hours'}; phone: ${data.phone || 'see the contact page'}.`}]};
        } catch { /* fall through to the generic line */ }
        return {role: 'assistant', content: [{text: 'Local test double: lookup completed.'}]};
      }
      const text = last.map(block => block.text ?? '').join(' ');
      if (/hour|open|where|directions|address|phone/i.test(text)) {
        return {role: 'assistant', content: [{toolUse: {toolUseId: 'local-store-info', name: 'store_info', input: {}}}]};
      }
      // Keyword extraction only — the double searches for a vehicle keyword
      // in the shopper's words, else the vehicle the page is about, else all.
      const keyword = text.match(/f-150|camry|cr-v|cx-5|outback|elantra|ford|toyota|honda|mazda|subaru|hyundai/i)?.[0];
      const contextStock = messages.flatMap(message => message.content ?? []).map(block => block.text ?? '').join(' ').match(/"stockNumber":"([\w-]+)"/)?.[1];
      const search = keyword ?? text.match(/\b[A-HJ-NPR-Z0-9]{17}\b/i)?.[0] ?? text.match(/\bstock\s+(?:number\s+)?[#:]?\s*([\w-]+)/i)?.[1] ?? contextStock ?? '';
      return {role: 'assistant', content: [{toolUse: {toolUseId: 'local-site-search', name: 'search_inventory', input: {query: search}}}]};
    }
    const result = last.find(block => block.toolResult)?.toolResult;
    if (result) {
      if (result.toolUseId === 'local-help-recheck' && result.status === 'success') {
        const search = messages.at(-2)?.content?.[0]?.toolUse?.input as {query: string};
        const question = search.query;
        return {role: 'assistant', content: [{toolUse: {toolUseId: 'local-file', name: 'submit_help_request', input: {question}}}]};
      }
      if (result.toolUseId === 'local-file') {
        const {data, error} = JSON.parse(result.content![0].text!);
        const text = error ? error.message : `I filed a help article request for “${data.title}” Watch it in Ideas under Workspace.`;
        return {role: 'assistant', content: [{text}]};
      }
      if (result.toolUseId === 'initial-help' || result.toolUseId === 'local-help' || result.toolUseId === 'local-help-recheck') {
        const text = result.status === 'error' ? 'The help lookup failed.' : localHelpReply(JSON.parse(result.content![0].text!).data);
        return {role: 'assistant', content: [{text}]};
      }
      // #229: a free-text lot review routes to get_lot_analytics; restate
      // only the payload's own headline figures, mirroring the lot_review
      // skill's wording, and name any section that did not load.
      if (result.toolUseId === 'local-lot-review') {
        if (result.status === 'error') return {role: 'assistant', content: [{text: 'Local test double: the lot analytics lookup failed.'}]};
        try {
          const data = JSON.parse(result.content?.[0]?.text ?? '{}').data;
          const money = (cents: number) => `$${(cents / 100).toFixed(2)}`;
          const loaded = (section: {status: string; value?: unknown}) => section?.status === 'fulfilled' ? section.value : null;
          const inv = loaded(data.inventory) as {count: number; totalCost: number; buckets: {count: number; totalCost: number}[]} | null;
          const sales = loaded(data.sales) as {count: number; medianDays: number | null; grossPerDay: number | null; span: number} | null;
          const turn = loaded(data.turn) as {rate: number | null; average: number} | null;
          const failed = (Object.entries(data) as [string, {status: string}][]).filter(([, s]) => s.status === 'rejected').map(([name]) => name);
          const lines: string[] = [];
          if (inv) lines.push(`On lot: ${inv.count} vehicle(s), ${money(inv.totalCost)} in cost. Capital in aged 91+: ${money(inv.buckets[3]?.totalCost ?? 0)} across ${inv.buckets[3]?.count ?? 0} vehicle(s).`);
          if (turn && sales) lines.push(turn.rate !== null ? `Turn rate: ${turn.rate.toFixed(1)}× — ${sales.count} sold ÷ ${Number(turn.average.toFixed(2))} average on lot (trailing 12 months).` :
            sales.count >= 10 && sales.span >= 180 ? 'Turn rate: not shown — no inventory at the reconstructed month ends.' :
            `Turn rate: not shown yet — it needs 10 sales across 6 months; you have ${sales.count} ${sales.count === 1 ? 'sale' : 'sales'} spanning ${sales.span} ${sales.span === 1 ? 'day' : 'days'}.`);
          if (sales) lines.push(sales.medianDays !== null && sales.grossPerDay !== null ? `Median days to sell: ${sales.medianDays} days. Gross per day: ${money(sales.grossPerDay)} (front gross ÷ days on lot, ${sales.count} sales, trailing 12 months).` :
            `Sales numbers need 5 sales before medians are shown; you have ${sales.count} sale(s) in the trailing 12 months.`);
          if (failed.length) lines.push(`Some sections could not be loaded: ${failed.join(', ')}. The numbers above are only from the sections that loaded.`);
          return {role: 'assistant', content: [{text: `Local test double: Lot review. ${lines.join('\n')}`}]};
        } catch { return {role: 'assistant', content: [{text: 'Local test double: lot analytics results were truncated.'}]}; }
      }
      if (result.toolUseId === 'local-recon-review') {
        if (result.status === 'error') return {role: 'assistant', content: [{text: 'Local test double: the recon board lookup failed.'}]};
        try {
          const data = JSON.parse(result.content?.[0]?.text ?? '{}').data;
          const money = (cents: number) => `$${(cents / 100).toFixed(2)}`;
          const loaded = (section: {status: string; value?: unknown}) => section?.status === 'fulfilled' ? section.value : null;
          const tiles = loaded(data.tiles) as {carsInRecon: number; costTiedUp: number; medianDaysToReady: number | null; finishedInWindow: number; waitingLongest: {stockNumber: string; vehicle: string; step: string; daysInStep: number} | null} | null;
          const stalled = loaded(data.stalled) as {rows: {basis: string}[]; total: number} | null;
          const failed = (Object.entries(data) as [string, {status: string}][]).filter(([, s]) => s.status === 'rejected').map(([name]) => name);
          const lines: string[] = [];
          if (tiles) {
            lines.push(`Cars in recon: ${tiles.carsInRecon}, ${money(tiles.costTiedUp)} of cost tied up in them.`);
            if (tiles.waitingLongest) lines.push(`Waiting longest: ${tiles.waitingLongest.vehicle} (stock ${tiles.waitingLongest.stockNumber}) — ${tiles.waitingLongest.daysInStep} days on ${tiles.waitingLongest.step}.`);
          }
          if (stalled) for (const row of stalled.rows) lines.push(row.basis);
          if (failed.length) lines.push(`Some sections could not be loaded: ${failed.join(', ')}. The numbers above are only from the sections that loaded.`);
          return {role: 'assistant', content: [{text: `Local test double: Recon review. ${lines.join('\n')}`}]};
        } catch { return {role: 'assistant', content: [{text: 'Local test double: recon board results were truncated.'}]}; }
      }
      if (result.toolUseId === 'local-equity-review' || result.toolUseId === 'local-equity-draft') {
        if (result.status === 'error') return {role: 'assistant', content: [{text: 'Local test double: the equity opportunities lookup failed.'}]};
        try {
          const envelope = JSON.parse(result.content?.[0]?.text ?? '{}');
          const entries = (envelope.data ?? []) as {customer: {name: string}; vehicle: {year: number; make: string; model: string} | null; monthsOwned: number; reasons: string[]; consent: {status: string}}[];
          const counts = envelope.counts as {opportunities: number; termEndingSoon: number; servicedRecently: number; goneQuiet: number} | undefined;
          if (result.toolUseId === 'local-equity-review') {
            const lines = [`Opportunities now: ${counts?.opportunities ?? entries.length} past customer(s). Term ending soon: ${counts?.termEndingSoon ?? 0}. Serviced here in the last 90 days and flagged: ${counts?.servicedRecently ?? 0}. Gone quiet: ${counts?.goneQuiet ?? 0}.`];
            for (const entry of entries.slice(0, 3)) lines.push(`${entry.customer.name} — ${entry.vehicle ? `${entry.vehicle.year} ${entry.vehicle.make} ${entry.vehicle.model}` : 'Vehicle unavailable'}, ${entry.monthsOwned} months owned. ${entry.reasons.join(' ')}${entry.consent.status === 'revoked' ? ' Consent revoked — do not contact.' : ''}`);
            return {role: 'assistant', content: [{text: `Local test double: Equity review. ${lines.join('\n')}`}]};
          }
          const allText = messages.flatMap(m => m.content ?? []).map(b => b.text ?? '').join(' ');
          // Declined-work prompts name the recommendation: draft a service
          // message from that row, never a trade pitch from the worklist.
          if (allText.includes('service work recommended')) {
            const declined = (envelope.declinedWork ?? []) as {customer: {name: string}; vehicleDescription: string; description: string; estimatedPriceCents: number; consent: {status: string}}[];
            const row = declined.find(r => allText.includes(r.customer.name) && allText.includes(r.description)) ?? declined.find(r => allText.includes(r.description));
            if (!row) return {role: 'assistant', content: [{text: 'Local test double: no declined-work row to draft from.'}]};
            if (row.consent.status === 'revoked') return {role: 'assistant', content: [{text: `Local test double: ${row.customer.name}'s consent is revoked — do not contact, so no draft.`}]};
            const first = row.customer.name.trim().split(/\s+/)[0];
            const money = (cents: number) => `$${(cents / 100).toFixed(2)}`;
            return {role: 'assistant', content: [{text: `Local test double: Draft for ${row.customer.name}: Hi ${first}, this is your dealership. When your ${row.vehicleDescription} was in, we recommended: ${row.description} (estimated ${money(row.estimatedPriceCents)}). It is still on file if you would like to get it done. (Draft only — nothing is sent.)`}]};
          }
          // Match the row the prompt names: customer name AND their car, so a
          // namesake or a repeat buyer's other deal cannot be picked instead.
          const entry = entries.find(e => allText.includes(e.customer.name) && (!e.vehicle || allText.includes(`${e.vehicle.year} ${e.vehicle.make} ${e.vehicle.model}`))) ?? entries.find(e => allText.includes(e.customer.name));
          if (!entry) return {role: 'assistant', content: [{text: 'Local test double: no equity opportunity row to draft from.'}]};
          if (entry.consent.status === 'revoked') return {role: 'assistant', content: [{text: `Local test double: ${entry.customer.name}'s consent is revoked — do not contact, so no draft.`}]};
          const first = entry.customer.name.trim().split(/\s+/)[0];
          const car = entry.vehicle ? `${entry.vehicle.year} ${entry.vehicle.make} ${entry.vehicle.model}` : 'car';
          return {role: 'assistant', content: [{text: `Local test double: Draft for ${entry.customer.name}: Hi ${first}, this is your dealership — you bought your ${car} here. ${entry.reasons[0] ?? ''} If you are thinking about what comes next, we would be glad to talk it over. (Draft only — nothing is sent.)`}]};
        } catch { return {role: 'assistant', content: [{text: 'Local test double: equity results were truncated.'}]}; }
      }
      if (result.status === 'error') return {role: 'assistant', content: [{text: 'Local test double: the inventory lookup failed.'}]};
      const raw = result.content?.[0]?.text ?? '{}';
      let summary = 'Inventory lookup completed.';
      try {
        const data = JSON.parse(raw).data;
        const rows = Array.isArray(data) ? data : data?.items;
        if (Array.isArray(rows)) summary = `Found ${rows.length} vehicle(s). ${rows.slice(0, 3).map(row => `${row.stockNumber}: ${row.year} ${row.make} ${row.model}`).join('; ')}`;
      } catch { summary = 'Inventory results were truncated.'; }
      return {role: 'assistant', content: [{text: `Local test double: ${summary}`}]};
    }
    // Context is a separate leading block; the offline double matches only the user's request.
    const prompt = last.length > 1 && /^(Current context:|No context record is available\.)/.test(last[0].text ?? '') ? last.slice(1) : last;
    const text = prompt.map(block => block.text ?? '').join(' ');
    const previous = messages.at(-2)?.content?.at(-1)?.text;
    const question = messages.at(-3)?.content?.at(-1)?.text;
    if (question && ((previous === localHelpReply([]) && /^(?:yes(?:,? please)?|please file it|file it)[.!]?$/i.test(text.trim())) ||
        (previous?.includes('freedms.co/help/') && /\b(?:please file|file a request)\b/i.test(text)))) {
      return {role: 'assistant', content: [{toolUse: {toolUseId: 'local-help-recheck', name: 'search_help', input: {query: question}}}]};
    }
    if (/^how (?:do|can) (?:i|we) |^how to /i.test(text)) {
      return {role: 'assistant', content: [{toolUse: {toolUseId: 'local-help', name: 'search_help', input: {query: text}}}]};
    }
    // #229: free-text lot review in a dealer's words routes to the same
    // priced read the Lot review skill runs, so the reply can restate the
    // Analytics figures instead of the generic double line.
    if (/\brecon review\b/i.test(text) || /\breview (?:my|the|our) recon\b/i.test(text) || /stuck in recon/i.test(text) || /what'?s stuck in recon/i.test(text)) {
      return {role: 'assistant', content: [{toolUse: {toolUseId: 'local-recon-review', name: 'get_recon_board', input: {}}}]};
    }
    if (/\blot review\b/i.test(text) || /\breview (?:my|the|our) lot\b/i.test(text)) {
      return {role: 'assistant', content: [{toolUse: {toolUseId: 'local-lot-review', name: 'get_lot_analytics', input: {}}}]};
    }
    // #236: equity review / draft-outreach prompts route to the same priced
    // read the Equity review skill runs.
    if (/\bdraft an outreach\b/i.test(text)) {
      return {role: 'assistant', content: [{toolUse: {toolUseId: 'local-equity-draft', name: 'get_equity_opportunities', input: {}}}]};
    }
    if (/\bequity review\b/i.test(text) || /who should I call/i.test(text)) {
      return {role: 'assistant', content: [{toolUse: {toolUseId: 'local-equity-review', name: 'get_equity_opportunities', input: {}}}]};
    }
    // #303: a bare vehicle make or model name is an inventory question —
    // the double searches vehicles with that term, never F&I products.
    const makeModel = text.match(/f-150|camry|corolla|accord|civic|cr-v|silverado|ford|toyota|honda|chevrolet|chevy|jeep|nissan|mazda|subaru|hyundai|kia|gmc/i)?.[0];
    if (/vehicle|\bvin\b|\bstock\b/i.test(text) || makeModel) {
      const search = text.match(/\b[A-HJ-NPR-Z0-9]{17}\b/i)?.[0] ?? text.match(/\bstock\s+(?:number\s+)?[#:]?\s*([\w-]+)/i)?.[1] ?? makeModel;
      return {role: 'assistant', content: [{toolUse: {toolUseId: 'local-lookup', name: 'search_vehicles', input: {limit: 10, ...(search ? {search} : {})}}}]};
    }
    return {role: 'assistant', content: [{text: 'This is the local assistant test double.'}]};
  }
}
