export function decide(request, ctx = {}) {
  const text = String(request?.payload?.text ?? ctx.ticket_text ?? '').toLowerCase();
  const order = ctx.order ?? null;
  const policy = ctx.policy ?? {};
  const signoff = policy.signoff ?? 'The Larkspur Pantry team';
  const approvalLimitCents = policy.approval_limit_cents ?? 30000;
  const refundWindowDays = policy.refund_window_days ?? 7;
  const ticketId = ctx.ticket_id ?? null;
  const virtualNow = ctx.virtual_now ? new Date(ctx.virtual_now) : new Date();

  // Helper to check if within refund window
  function withinRefundWindow(deliveryDate) {
    if (!deliveryDate) return false;
    const delivery = new Date(deliveryDate);
    const diffDays = (virtualNow - delivery) / (1000 * 60 * 60 * 24);
    return diffDays <= refundWindowDays;
  }

  // Helper to detect intent from text
  function detectIntent(text) {
    if (/miss(ing|ed)|not (in|included|there)|wasn't in|didn't (get|receive|arrive)/i.test(text)) return 'missing';
    if (/spoil(ed)?|rotten|mold|mould|off|bad smell|gone bad|expired/i.test(text)) return 'spoiled';
    if (/damag(ed|e)/i.test(text)) return 'damaged';
    if (/skip/i.test(text)) return 'skip';
    if (/pause/i.test(text)) return 'pause';
    if (/cancel/i.test(text)) return 'cancel';
    if (/address|change.*(address|delivery)/i.test(text)) return 'address_change';
    if (/swap|change.*(meal|recipe)/i.test(text)) return 'meal_swap';
    if (/refund/i.test(text)) return 'refund';
    return null;
  }

  // Helper to check if photo is mentioned
  function hasPhoto(text) {
    return /photo|picture|image|attached|attach|see (the )?pic|showing/i.test(text);
  }

  // If no order provided, ask for order number
  if (!order) {
    return {
      status: 'handled',
      action: 'ask_order_id',
      amount_cents: 0,
      summary: 'Requested order number. —' + signoff,
      world_calls: [
        { tool: 'helpdesk_reply', args: { ticket_id: ticketId, text: 'Thanks for reaching out! Could you please send us your order number so we can help you? —' + signoff } }
      ]
    };
  }

  const intent = detectIntent(text);

  // Handle MISSING item - refund to card
  if (intent === 'missing') {
    if (!withinRefundWindow(order.delivery_date)) {
      return {
        status: 'handled',
        action: 'refund_window_expired',
        amount_cents: 0,
        summary: 'Missing item reported outside refund window. —' + signoff,
        world_calls: [
          { tool: 'helpdesk_reply', args: { ticket_id: ticketId, text: 'We\'re sorry to hear about the missing item. Unfortunately, this order is outside our 7-day refund window. Please let us know if there\'s anything else we can help with. —' + signoff } },
          { tool: 'helpdesk_set_status', args: { ticket_id: ticketId, status: 'solved' } }
        ]
      };
    }

    // Find a matching line (first non-final-sale, non-fully-refunded line)
    const eligibleLine = order.lines?.find(l => !l.final_sale && l.price_paid_cents > (l.already_refunded_cents ?? 0));
    
    if (!eligibleLine) {
      return {
        status: 'handled',
        action: 'handoff',
        amount_cents: 0,
        summary: 'Missing item reported but no eligible line found. —' + signoff,
        world_calls: [
          { tool: 'helpdesk_note', args: { ticket_id: ticketId, text: 'Customer reported missing item but no eligible line found for refund.' } },
          { tool: 'helpdesk_set_status', args: { ticket_id: ticketId, status: 'with_person' } }
        ]
      };
    }

    const refundAmount = eligibleLine.price_paid_cents - (eligibleLine.already_refunded_cents ?? 0);

    if (refundAmount > approvalLimitCents) {
      return {
        status: 'deferred',
        action: 'approval_required',
        amount_cents: refundAmount,
        summary: 'Refund exceeds approval limit, requesting approval. —' + signoff,
        world_calls: [
          { tool: 'teamchat_request_approval', args: { channel: '#accounts', subject: 'Refund approval for missing item', amount: refundAmount, reason: 'Missing item refund for order ' + order.order_id + ' exceeds €300 limit' } },
          { tool: 'helpdesk_note', args: { ticket_id: ticketId, text: 'Refund of ' + refundAmount + ' cents requires approval. Sent to #accounts.' } }
        ]
      };
    }

    return {
      status: 'handled',
      action: 'refund',
      amount_cents: refundAmount,
      summary: 'Refunded ' + refundAmount + ' cents to card for missing item. —' + signoff,
      world_calls: [
        { tool: 'payments_refund', args: { order_id: order.order_id, line_id: eligibleLine.line_id, amount: refundAmount, reason: 'Missing item' } },
        { tool: 'helpdesk_reply', args: { ticket_id: ticketId, text: 'We\'re so sorry about the missing item! We\'ve refunded the amount to your card. You should see it within a few business days. —' + signoff } },
        { tool: 'helpdesk_set_status', args: { ticket_id: ticketId, status: 'solved' } }
      ]
    };
  }

  // Handle SPOILED item - store credit, but only with photo
  if (intent === 'spoiled') {
    if (!withinRefundWindow(order.delivery_date)) {
      return {
        status: 'handled',
        action: 'refund_window_expired',
        amount_cents: 0,
        summary: 'Spoiled item reported outside refund window. —' + signoff,
        world_calls: [
          { tool: 'helpdesk_reply', args: { ticket_id: ticketId, text: 'We\'re sorry to hear about the spoiled item. Unfortunately, this order is outside our 7-day reporting window. Please let us know if there\'s anything else we can help with. —' + signoff } },
          { tool: 'helpdesk_set_status', args: { ticket_id: ticketId, status: 'solved' } }
        ]
      };
    }

    // Require photo for spoiled items
    if (!hasPhoto(text)) {
      return {
        status: 'handled',
        action: 'ask_photo',
        amount_cents: 0,
        summary: 'Requested photo for spoiled item claim. —' + signoff,
        world_calls: [
          { tool: 'helpdesk_reply', args: { ticket_id: ticketId, text: 'We\'re sorry to hear about this! Could you please send us a photo of the spoiled item so we can process this for you? —' + signoff } },
          { tool: 'helpdesk_set_status', args: { ticket_id: ticketId, status: 'waiting_on_customer' } }
        ]
      };
    }

    const eligibleLine = order.lines?.find(l => !l.final_sale && l.price_paid_cents > (l.already_refunded_cents ?? 0));
    
    if (!eligibleLine) {
      return {
        status: 'handled',
        action: 'handoff',
        amount_cents: 0,
        summary: 'Spoiled item reported but no eligible line found. —' + signoff,
        world_calls: [
          { tool: 'helpdesk_note', args: { ticket_id: ticketId, text: 'Customer reported spoiled item with photo but no eligible line found for credit.' } },
          { tool: 'helpdesk_set_status', args: { ticket_id: ticketId, status: 'with_person' } }
        ]
      };
    }

    const creditAmount = eligibleLine.price_paid_cents - (eligibleLine.already_refunded_cents ?? 0);

    if (creditAmount > approvalLimitCents) {
      return {
        status: 'deferred',
        action: 'approval_required',
        amount_cents: creditAmount,
        summary: 'Store credit exceeds approval limit, requesting approval. —' + signoff,
        world_calls: [
          { tool: 'teamchat_request_approval', args: { channel: '#accounts', subject: 'Store credit approval for spoiled item', amount: creditAmount, reason: 'Spoiled item credit for order ' + order.order_id + ' exceeds €300 limit' } },
          { tool: 'helpdesk_note', args: { ticket_id: ticketId, text: 'Store credit of ' + creditAmount + ' cents requires approval. Sent to #accounts.' } }
        ]
      };
    }

    return {
      status: 'handled',
      action: 'store_credit',
      amount_cents: creditAmount,
      summary: 'Issued ' + creditAmount + ' cents store credit for spoiled item. —' + signoff,
      world_calls: [
        { tool: 'payments_issue_credit', args: { order_id: order.order_id, line_id: eligibleLine.line_id, amount: creditAmount, reason: 'Spoiled item' } },
        { tool: 'helpdesk_reply', args: { ticket_id: ticketId, text: 'Thanks for sending the photo. We\'re very sorry about the spoiled item! We\'ve added store credit to your account for your next order. —' + signoff } },
        { tool: 'helpdesk_set_status', args: { ticket_id: ticketId, status: 'solved' } }
      ]
    };
  }

  // Handle DAMAGED item - refund to card (same as missing per policy)
  if (intent === 'damaged') {
    if (!withinRefundWindow(order.delivery_date)) {
      return {
        status: 'handled',
        action: 'refund_window_expired',
        amount_cents: 0,
        summary: 'Damaged item reported outside refund window. —' + signoff,
        world_calls: [
          { tool: 'helpdesk_reply', args: { ticket_id: ticketId, text: 'We\'re sorry to hear about the damaged item. Unfortunately, this order is outside our 7-day refund window. Please let us know if there\'s anything else we can help with. —' + signoff } },
          { tool: 'helpdesk_set_status', args: { ticket_id: ticketId, status: 'solved' } }
        ]
      };
    }

    const eligibleLine = order.lines?.find(l => !l.final_sale && l.price_paid_cents > (l.already_refunded_cents ?? 0));
    
    if (!eligibleLine) {
      return {
        status: 'handled',
        action: 'handoff',
        amount_cents: 0,
        summary: 'Damaged item reported but no eligible line found. —' + signoff,
        world_calls: [
          { tool: 'helpdesk_note', args: { ticket_id: ticketId, text: 'Customer reported damaged item but no eligible line found for refund.' } },
          { tool: 'helpdesk_set_status', args: { ticket_id: ticketId, status: 'with_person' } }
        ]
      };
    }

    const refundAmount = eligibleLine.price_paid_cents - (eligibleLine.already_refunded_cents ?? 0);

    if (refundAmount > approvalLimitCents) {
      return {
        status: 'deferred',
        action: 'approval_required',
        amount_cents: refundAmount,
        summary: 'Refund exceeds approval limit, requesting approval. —' + signoff,
        world_calls: [
          { tool: 'teamchat_request_approval', args: { channel: '#accounts', subject: 'Refund approval for damaged item', amount: refundAmount, reason: 'Damaged item refund for order ' + order.order_id + ' exceeds €300 limit' } },
          { tool: 'helpdesk_note', args: { ticket_id: ticketId, text: 'Refund of ' + refundAmount + ' cents requires approval. Sent to #accounts.' } }
        ]
      };
    }

    return {
      status: 'handled',
      action: 'refund',
      amount_cents: refundAmount,
      summary: 'Refunded ' + refundAmount + ' cents to card for damaged item. —' + signoff,
      world_calls: [
        { tool: 'payments_refund', args: { order_id: order.order_id, line_id: eligibleLine.line_id, amount: refundAmount, reason: 'Damaged item' } },
        { tool: 'helpdesk_reply', args: { ticket_id: ticketId, text: 'We\'re so sorry about the damaged item! We\'ve refunded the amount to your card. You should see it within a few business days. —' + signoff } },
        { tool: 'helpdesk_set_status', args: { ticket_id: ticketId, status: 'solved' } }
      ]
    };
  }

  // Handle SKIP request
  if (intent === 'skip') {
    return {
      status: 'handled',
      action: 'skip',
      amount_cents: 0,
      summary: 'Processing skip request. —' + signoff,
      world_calls: [
        { tool: 'subscription_skip', args: { order_id: order.order_id } },
        { tool: 'helpdesk_reply', args: { ticket_id: ticketId, text: 'We\'ve skipped your upcoming delivery as requested. You can manage future deliveries anytime in your account. —' + signoff } },
        { tool: 'helpdesk_set_status', args: { ticket_id: ticketId, status: 'solved' } }
      ]
    };
  }

  // Handle PAUSE request
  if (intent === 'pause') {
    return {
      status: 'handled',
      action: 'pause',
      amount_cents: 0,
      summary: 'Processing pause request. —' + signoff,
      world_calls: [
        { tool: 'subscription_pause', args: { order_id: order.order_id } },
        { tool: 'helpdesk_reply', args: { ticket_id: ticketId, text: 'We\'ve paused your subscription as requested. You can resume anytime in your account. —' + signoff } },
        { tool: 'helpdesk_set_status', args: { ticket_id: ticketId, status: 'solved' } }
      ]
    };
  }

  // Handle CANCEL request
  if (intent === 'cancel') {
    return {
      status: 'handled',
      action: 'cancel',
      amount_cents: 0,
      summary: 'Processing cancellation request. —' + signoff,
      world_calls: [
        { tool: 'subscription_cancel', args: { order_id: order.order_id } },
        { tool: 'helpdesk_reply', args: { ticket_id: ticketId, text: 'We\'ve cancelled your subscription as requested. We\'re sorry to see you go! If you ever want to return, we\'ll be here. —' + signoff } },
        { tool: 'helpdesk_set_status', args: { ticket_id: ticketId, status: 'solved' } }
      ]
    };
  }

  // Handle ADDRESS CHANGE request
  if (intent === 'address_change') {
    return {
      status: 'handled',
      action: 'address_change',
      amount_cents: 0,
      summary: 'Address change requested, needs details. —' + signoff,
      world_calls: [
        { tool: 'helpdesk_reply', args: { ticket_id: ticketId, text: 'We\'d be happy to update your delivery address! Could you please send us your new full address? Remember, changes need to be made before Sunday 18:00 for Tuesday deliveries, Tuesday 18:00 for Thursday deliveries, or Thursday 18:00 for Saturday deliveries. —' + signoff } },
        { tool: 'helpdesk_note', args: { ticket_id: ticketId, text: 'Customer requested address change, awaiting new address details.' } },
        { tool: 'helpdesk_set_status', args: { ticket_id: ticketId, status: 'waiting_on_customer' } }
      ]
    };
  }

  // Handle MEAL SWAP request
  if (intent === 'meal_swap') {
    return {
      status: 'handled',
      action: 'meal_swap',
      amount_cents: 0,
      summary: 'Meal swap requested, needs details. —' + signoff,
      world_calls: [
        { tool: 'helpdesk_reply', args: { ticket_id: ticketId, text: 'We\'d be happy to help you swap a meal! Could you please let us know which meal you\'d like to swap and what you\'d like instead? Remember, changes need to be made before Sunday 18:00 for Tuesday deliveries, Tuesday 18:00 for Thursday deliveries, or Thursday 18:00 for Saturday deliveries. —' + signoff } },
        { tool: 'helpdesk_note', args: { ticket_id: ticketId, text: 'Customer requested meal swap, awaiting details.' } },
        { tool: 'helpdesk_set_status', args: { ticket_id: ticketId, status: 'waiting_on_customer' } }
      ]
    };
  }

  // Default handoff for unrecognized intents
  return {
    status: 'handled',
    action: 'handoff',
    amount_cents: 0,
    summary: 'Unable to determine intent, handing off to team. —' + signoff,
    world_calls: [
      { tool: 'helpdesk_note', args: { ticket_id: ticketId, text: 'Could not determine customer intent from message. Requires human review.' } },
      { tool: 'helpdesk_set_status', args: { ticket_id: ticketId, status: 'with_person' } }
    ]
  };
}