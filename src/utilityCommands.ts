// Platform-neutral requests. An adapter can implement a subset on desktop.
export type Utility =
  | { action: 'camera' | 'battery' | 'home' | 'recents' | 'notifications' | 'quickSettings' }
  | { action: 'directions' | 'calendar' | 'email'; value: string };

export function parseUtility(text: string): Utility | null {
  if (/^(?:open |launch |start )(?:the |my )?camera$/i.test(text)) return { action: 'camera' };
  if (/^(?:(?:what(?:'s| is) |check |show )(?:my |the )?)?battery(?: level| percentage| status)?\??$/i.test(text))
    return { action: 'battery' };
  if (/^(?:go home|go to (?:the )?home screen)$/i.test(text)) return { action: 'home' };
  if (/^(open|show) (?:my )?(recent apps|recents)$/i.test(text)) return { action: 'recents' };
  if (/^(open|show) (?:my )?notifications$/i.test(text)) return { action: 'notifications' };
  if (/^(open|show) (quick settings|quick panel)$/i.test(text)) return { action: 'quickSettings' };
  const route = text.match(/^(?:navigate to|(?:get |show )?directions to|take me to) (.+)$/i);
  if (route) return { action: 'directions', value: route[1].trim() };
  const event = text.match(/^(?:add|create|draft) (?:a |an )?calendar event(?: called| titled| for)? (.+)$/i);
  if (event) return { action: 'calendar', value: event[1].trim() };
  const email = text.match(/^(?:draft (?:an )?email to|email) ([\w.+-]+@[\w.-]+\.\w+)$/i);
  return email ? { action: 'email', value: email[1] } : null;
}

export function describeUtility(request: Utility): string {
  switch (request.action) {
    case 'directions': return 'Directions to ' + request.value;
    case 'calendar': return 'Draft calendar event for ' + request.value;
    case 'email': return 'Draft email to ' + request.value;
    case 'battery': return 'Battery level';
    case 'camera': return 'Open camera';
    case 'home': return 'Go home';
    case 'notifications': return 'Open notifications';
    case 'recents': return 'Show recent apps';
    case 'quickSettings': return 'Open quick settings';
  }
}
