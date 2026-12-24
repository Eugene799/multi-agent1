/**
 * Domain data for each Founding 100 app. The generator turns one spec into a
 * working app workspace: real fields, sample records, statuses and actions
 * specific to that app, not a renamed copy of the same page.
 */

export type FoundingArchetype =
  | 'tracker'
  | 'inbox'
  | 'planner'
  | 'calculator'
  | 'studio'
  | 'directory'
  | 'portal'
  | 'dashboard'
  | 'showcase'
  | 'workspace';

export type FoundingCalculatorOperation =
  | 'add'
  | 'subtract'
  | 'multiply'
  | 'contrast';

export interface FoundingAppRecord {
  title: string;
  detail: string;
  value: string;
  status: string;
}

export interface FoundingAppSpec {
  archetype: FoundingArchetype;
  /** Singular noun for one record, e.g. "invoice". */
  entity: string;
  /** Plural noun used in headings and counters. */
  plural: string;
  /** Primary action label, e.g. "Add invoice". */
  action: string;
  statuses: readonly [string, string, string];
  /** Labels for the title, detail and value inputs / columns. */
  fields: readonly [string, string, string];
  records: readonly [FoundingAppRecord, FoundingAppRecord, FoundingAppRecord];
  operation?: FoundingCalculatorOperation;
  metric?: string;
  inputs?: readonly [string, string];
}

type RecordTuple = readonly [title: string, detail: string, value: string, status: string];

function spec(
  archetype: FoundingArchetype,
  entity: string,
  plural: string,
  action: string,
  statuses: readonly [string, string, string],
  fields: readonly [string, string, string],
  rawRecords: readonly [RecordTuple, RecordTuple, RecordTuple],
  options: {
    operation?: FoundingCalculatorOperation;
    metric?: string;
    inputs?: readonly [string, string];
  } = {}
): FoundingAppSpec {
  return {
    archetype,
    entity,
    plural,
    action,
    statuses,
    fields,
    records: [
      {
        title: rawRecords[0][0],
        detail: rawRecords[0][1],
        value: rawRecords[0][2],
        status: rawRecords[0][3],
      },
      {
        title: rawRecords[1][0],
        detail: rawRecords[1][1],
        value: rawRecords[1][2],
        status: rawRecords[1][3],
      },
      {
        title: rawRecords[2][0],
        detail: rawRecords[2][1],
        value: rawRecords[2][2],
        status: rawRecords[2][3],
      },
    ],
    ...options,
  };
}

export const FOUNDING_APP_SPECS: Readonly<Record<string, FoundingAppSpec>> = {
  invoicepilot: spec(
    'tracker',
    'invoice',
    'invoices',
    'Add invoice',
    ['Draft', 'Sent', 'Paid'],
    ['Client', 'Description', 'Amount'],
    [
      ['Acme Studio website redesign', 'Net 14 - due Friday', '$4,800', 'Draft'],
      ['Northwind monthly retainer', 'Net 30 - reminder on', '$2,400', 'Sent'],
      ['Bluebird brand sprint', 'Paid by card', '$1,850', 'Paid'],
    ]
  ),
  receiptsorter: spec(
    'inbox',
    'receipt',
    'receipts',
    'Add receipt',
    ['New', 'Reviewed', 'Filed'],
    ['Merchant', 'Receipt note', 'Amount'],
    [
      ['Figma annual plan', 'Design software - paid by card', '$144.00', 'New'],
      ['Union Square Cafe', 'Client lunch - billable', '$86.40', 'Reviewed'],
      ['Delta Air Lines', 'Conference flight - Q1 travel', '$412.90', 'Filed'],
    ]
  ),
  cashflowcompass: spec(
    'calculator',
    'forecast',
    'forecasts',
    'Save forecast',
    ['Saved', 'Watching', 'Alert'],
    ['Monthly inflow', 'Monthly outflow', 'Currency'],
    [
      ['Base case', '13-week forecast from QuickBooks', '$18,400', 'Saved'],
      ['Late invoices', 'Two retainers slip 30 days', '$6,200', 'Watching'],
      ['Hiring plan', 'Add one contractor in May', '-$2,100', 'Alert'],
    ],
    { operation: 'subtract', metric: 'Net cashflow', inputs: ['18400', '12600'] }
  ),
  subscriptionsentry: spec(
    'tracker',
    'subscription',
    'subscriptions',
    'Add subscription',
    ['Active', 'Renewing', 'Canceled'],
    ['Tool', 'Owner', 'Annual cost'],
    [
      ['Figma Organization', 'Design team - renews Jun 12', '$1,800', 'Renewing'],
      ['Datadog Pro', 'Platform - usage alert on', '$4,320', 'Active'],
      ['Legacy CRM', 'Sales - cancellation checklist done', '$2,160', 'Canceled'],
    ]
  ),
  'taxvault-organizer': spec(
    'workspace',
    'document',
    'documents',
    'Add document',
    ['Missing', 'Collected', 'Filed'],
    ['Document', 'Tax category', 'Owner'],
    [
      ['Q4 payroll summary', 'Payroll deduction - 4 files', 'Payroll', 'Collected'],
      ['Home office internet', 'Utility deduction - 12 bills', 'Utilities', 'Missing'],
      ['Charitable gifts', 'Donation receipts - verified', 'Charity', 'Filed'],
    ]
  ),
  'quotebuilder-pro': spec(
    'tracker',
    'quote',
    'quotes',
    'Add quote',
    ['Draft', 'Sent', 'Accepted'],
    ['Client', 'Scope', 'Total'],
    [
      ['Harbor Coffee rebrand', 'Logo, packaging, launch kit', '$9,500', 'Draft'],
      ['Cedar Clinic website', 'Six pages plus booking flow', '$12,800', 'Sent'],
      ['Atlas Fitness app', 'Onboarding and member portal', '$18,200', 'Accepted'],
    ]
  ),
  'leadheat-ranker': spec(
    'inbox',
    'lead',
    'leads',
    'Add lead',
    ['New', 'Hot', 'Nurture'],
    ['Lead', 'Signal', 'Score'],
    [
      ['Maya Chen - Northstar Labs', 'Demo request - 40 seats', '92', 'Hot'],
      ['Devon Price - Brightline', 'Downloaded pricing guide', '74', 'New'],
      ['Priya Shah - Orbit Co', 'Opened three emails', '58', 'Nurture'],
    ]
  ),
  'followup-rhythm': spec(
    'planner',
    'follow-up',
    'follow-ups',
    'Add follow-up',
    ['Today', 'Scheduled', 'Replied'],
    ['Prospect', 'Touch', 'Channel'],
    [
      ['Northstar Labs', 'Send case study follow-up', 'Email', 'Today'],
      ['Brightline Health', 'Share pilot checklist', 'Email', 'Scheduled'],
      ['Orbit Co', 'Reply received - book call', 'LinkedIn', 'Replied'],
    ]
  ),
  proposalpilot: spec(
    'studio',
    'proposal section',
    'proposal sections',
    'Add section',
    ['Draft', 'In review', 'Approved'],
    ['Client brief', 'Tone', 'Format'],
    [
      ['Discovery summary', 'Goals, stakeholders, and success measures', 'Scope', 'Draft'],
      ['Milestones and pricing', 'Three phases with fixed fees', 'Pricing', 'In review'],
      ['Assumptions', 'Client provides brand assets and access', 'Terms', 'Approved'],
    ]
  ),
  'callnotes-crm-sync': spec(
    'workspace',
    'call note',
    'call notes',
    'Add call note',
    ['To sync', 'Synced', 'Flagged'],
    ['Call', 'Summary note', 'CRM owner'],
    [
      ['Northstar Labs discovery', 'Budget approved for Q3 - next step: security review', 'HubSpot', 'To sync'],
      ['Brightline renewal call', 'Requested annual plan and onboarding date', 'HubSpot', 'Synced'],
      ['Orbit Co demo', 'Objection: migration time - send checklist', 'HubSpot', 'Flagged'],
    ]
  ),
  'supporttriage-board': spec(
    'inbox',
    'ticket',
    'tickets',
    'Add ticket',
    ['New', 'In progress', 'Resolved'],
    ['Ticket', 'Customer note', 'Priority'],
    [
      ['Billing portal login loop', 'Enterprise - 12 users blocked', 'Urgent', 'New'],
      ['Import fails on CSV', 'Pro plan - workaround shared', 'High', 'In progress'],
      ['Invoice PDF typo', 'Resolved with corrected copy', 'Normal', 'Resolved'],
    ]
  ),
  'helpcenter-composer': spec(
    'studio',
    'article',
    'articles',
    'Add article',
    ['Draft', 'Review', 'Published'],
    ['Resolved ticket', 'Audience', 'Format'],
    [
      ['Reset a team password', 'Step-by-step with admin screenshots', 'Admin guide', 'Draft'],
      ['Export monthly usage', 'Billing owners - CSV walkthrough', 'How-to', 'Review'],
      ['Connect a custom domain', 'Launch checklist with DNS notes', 'Setup', 'Published'],
    ]
  ),
  refundradar: spec(
    'portal',
    'refund request',
    'refund requests',
    'Add request',
    ['New', 'Approved', 'Refunded'],
    ['Customer', 'Order note', 'Reason'],
    [
      ['Order #4812 - A. Rivera', 'Opened box - item damaged in transit', 'Damaged', 'New'],
      ['Order #4799 - J. Patel', 'Duplicate purchase - card refund', 'Duplicate', 'Approved'],
      ['Order #4655 - M. Chen', 'Refund sent - 3 to 5 days', 'Changed mind', 'Refunded'],
    ]
  ),
  'onboarding-checklists': spec(
    'workspace',
    'milestone',
    'milestones',
    'Add milestone',
    ['Todo', 'Waiting', 'Done'],
    ['Milestone', 'Owner note', 'Due'],
    [
      ['Kickoff call completed', 'Shared workspace and goals', 'Week 1', 'Done'],
      ['Import customer data', 'Waiting on CSV from client', 'Week 2', 'Waiting'],
      ['Team training session', 'Book two live walkthroughs', 'Week 3', 'Todo'],
    ]
  ),
  'livechat-coach': spec(
    'studio',
    'reply draft',
    'reply drafts',
    'Add reply draft',
    ['Draft', 'Edited', 'Sent'],
    ['Customer message', 'Tone', 'Help source'],
    [
      ['How do I add a teammate?', 'Invite from Settings - Team', 'Invite guide', 'Draft'],
      ['My export is stuck', 'Check browser download permissions', 'Export help', 'Edited'],
      ['Can I switch plans?', 'Upgrade anytime - prorated billing', 'Billing FAQ', 'Sent'],
    ]
  ),
  campaigncanvas: spec(
    'planner',
    'campaign task',
    'campaign tasks',
    'Add task',
    ['Plan', 'Active', 'Done'],
    ['Campaign task', 'Channel note', 'Owner'],
    [
      ['Launch teaser video', 'Shoot and schedule for Tuesday', 'Social', 'Plan'],
      ['Email wave one', 'Build segment and draft copy', 'Email', 'Active'],
      ['Partner co-marketing post', 'Approve quotes with partner', 'Partners', 'Done'],
    ]
  ),
  'adcopy-lab': spec(
    'studio',
    'ad variant',
    'ad variants',
    'Add variant',
    ['Draft', 'Testing', 'Winner'],
    ['Product brief', 'Audience', 'Format'],
    [
      ['Time-saving angle', 'Busy founders doing admin at night', 'Short ad', 'Draft'],
      ['Proof angle', 'Teams switching from spreadsheets', 'Long ad', 'Testing'],
      ['Outcome angle', 'Close books without weekend work', 'Headline', 'Winner'],
    ]
  ),
  'socialpulse-calendar': spec(
    'planner',
    'post',
    'posts',
    'Add post',
    ['Idea', 'Scheduled', 'Posted'],
    ['Post idea', 'Caption note', 'Channel'],
    [
      ['Behind the scenes reel', 'Show packing and fulfillment', 'Instagram', 'Idea'],
      ['Weekly tips carousel', 'Five ways to organize invoices', 'LinkedIn', 'Scheduled'],
      ['Customer spotlight', 'Interview with Harbor Coffee', 'LinkedIn', 'Posted'],
    ]
  ),
  'landingpage-rater': spec(
    'dashboard',
    'page section',
    'page sections',
    'Add section',
    ['Review', 'Fix', 'Passed'],
    ['Page section', 'Reviewer note', 'Score'],
    [
      ['Hero headline', 'Offer is clear - add proof near CTA', 'Clarity', 'Fix'],
      ['Pricing section', 'Three tiers are easy to scan', 'Structure', 'Passed'],
      ['Testimonials', 'Add company names and results', 'Proof', 'Review'],
    ]
  ),
  newsletterstudio: spec(
    'workspace',
    'issue section',
    'issue sections',
    'Add section',
    ['Draft', 'Scheduled', 'Sent'],
    ['Issue section', 'Draft note', 'Owner'],
    [
      ['Issue 42 - Opening note', 'Why calm tools win busy weeks', 'Editor', 'Draft'],
      ['Tool of the month', 'Invoice reminder workflow', 'Writer', 'Scheduled'],
      ['Reader mailbag', 'Three answers on pricing', 'Editor', 'Sent'],
    ]
  ),
  'brandvoice-guard': spec(
    'studio',
    'draft excerpt',
    'draft excerpts',
    'Add excerpt',
    ['Flagged', 'Edited', 'Approved'],
    ['Draft excerpt', 'Tone goal', 'Rule'],
    [
      ['We are the best platform ever', 'Too boastful - add a concrete proof point', 'Humble confidence', 'Flagged'],
      ['Get started in minutes', 'Clear and useful - keep line', 'Plain language', 'Approved'],
      ['Revolutionary synergy engine', 'Off-brand jargon - rewrite plainly', 'No jargon', 'Edited'],
    ]
  ),
  'localseo-grid': spec(
    'dashboard',
    'service area',
    'service areas',
    'Add area',
    ['Up', 'Flat', 'Down'],
    ['Service area', 'Local note', 'Rank'],
    [
      ['Downtown Austin', 'Map pack moved up after new reviews', '3', 'Up'],
      ['East Side', 'Stable ranking for emergency repair', '6', 'Flat'],
      ['North Loop', 'Competitor opened two blocks away', '9', 'Down'],
    ]
  ),
  'eventinvite-engine': spec(
    'portal',
    'guest',
    'guests',
    'Add guest',
    ['Invited', 'RSVP', 'Reminded'],
    ['Guest', 'Ticket tier', 'Party size'],
    [
      ['Jordan Lee', 'VIP pass - paid', 'Evening table', 'RSVP'],
      ['Sam Rivera', 'General admission - plus one', 'General', 'Invited'],
      ['Avery Chen', 'Workshop add-on', 'Workshop', 'Reminded'],
    ]
  ),
  'conferenceschedule-builder': spec(
    'planner',
    'session',
    'sessions',
    'Add session',
    ['Draft', 'Confirmed', 'Published'],
    ['Session', 'Track and room', 'Speaker'],
    [
      ['Opening keynote', 'Main hall - 9:00 AM', 'Dr. Lena Ortiz', 'Confirmed'],
      ['Hands-on AI workshop', 'Room 204 - 90 minutes', 'Marcus Hill', 'Draft'],
      ['Founder roundtable', 'Track B - 2:00 PM', 'Priya Nair', 'Published'],
    ]
  ),
  'weddingseat-planner': spec(
    'planner',
    'guest group',
    'guest groups',
    'Add guest group',
    ['Unassigned', 'Seated', 'Confirmed'],
    ['Guest group', 'Table note', 'Table'],
    [
      ['Maya and family', 'Table 4 - near garden doors', 'Table 4', 'Seated'],
      ['College friends', 'Table 7 - keeps group together', 'Table 7', 'Confirmed'],
      ['Cousin Sam plus one', 'Needs aisle seat', 'Unassigned', 'Unassigned'],
    ]
  ),
  ticketcheckin: spec(
    'tracker',
    'ticket',
    'tickets',
    'Add ticket',
    ['Sold', 'Checked in', 'Void'],
    ['Attendee', 'Ticket type', 'Code'],
    [
      ['Jordan Lee', 'Evening pass - general', 'TCK-2048', 'Checked in'],
      ['Avery Chen', 'Workshop add-on', 'TCK-2091', 'Sold'],
      ['Sam Rivera', 'Refunded before event', 'TCK-1974', 'Void'],
    ]
  ),
  speakerkit: spec(
    'studio',
    'speaker asset',
    'speaker assets',
    'Add asset',
    ['Draft', 'Review', 'Approved'],
    ['Speaker notes', 'Voice', 'Asset'],
    [
      ['Short bio', 'Product leader focused on calm operations', 'Third person', 'Draft'],
      ['Session blurb', 'Workshop on reducing admin drag', 'Promotional', 'Review'],
      ['Promo packet', 'Headshot, intro, and talking points', 'Approved', 'Approved'],
    ]
  ),
  freelanceflow: spec(
    'dashboard',
    'project',
    'projects',
    'Add project',
    ['Active', 'Due', 'Paid'],
    ['Client project', 'Time and budget note', 'Value'],
    [
      ['Harbor Coffee - rebrand', '14 hours logged - 60 percent complete', '$9,500', 'Active'],
      ['Cedar Clinic - website', 'Invoice due in 5 days', '$12,800', 'Due'],
      ['Atlas Fitness - portal', 'Final invoice paid', '$18,200', 'Paid'],
    ]
  ),
  vendorvault: spec(
    'tracker',
    'vendor',
    'vendors',
    'Add vendor',
    ['Active', 'Renewing', 'Review'],
    ['Vendor', 'Contract note', 'Annual spend'],
    [
      ['Cloud hosting', 'Renews Sep 30 - owner: infra', '$8,400', 'Renewing'],
      ['Payroll service', 'Auto-renews - usage steady', '$3,600', 'Active'],
      ['Office cleaning', 'Price up 12 percent - review bids', '$6,000', 'Review'],
    ]
  ),
  inventoryloop: spec(
    'tracker',
    'item',
    'items',
    'Add item',
    ['In stock', 'Low', 'Reorder'],
    ['Item', 'Supplier note', 'On hand'],
    [
      ['Kraft mailer boxes', 'Reorder point 80 - lead time 5 days', '42', 'Reorder'],
      ['Brand tape rolls', 'Supplier confirmed shipment', '96', 'In stock'],
      ['Gift note cards', 'Only 3 packs left', '18', 'Low'],
    ]
  ),
  'shiftswap-board': spec(
    'planner',
    'shift',
    'shifts',
    'Add shift',
    ['Open', 'Pending', 'Approved'],
    ['Shift', 'Swap note', 'Coverage'],
    [
      ['Fri 4pm - 8pm front desk', 'Maya asked to swap with Sam', 'Maya and Sam', 'Pending'],
      ['Sat 9am - 1pm kitchen', 'Open shift - need one cover', 'Open', 'Open'],
      ['Sun 12pm - 6pm bar', 'Approved by manager Dana', 'Sam and Jordan', 'Approved'],
    ]
  ),
  'sop-library': spec(
    'workspace',
    'procedure',
    'procedures',
    'Add procedure',
    ['Draft', 'Review', 'Published'],
    ['Procedure', 'Step note', 'Owner'],
    [
      ['Refund approval steps', 'Manager check under $200 - owner review', 'Support', 'Published'],
      ['Weekly bank reconciliation', 'Two-person check every Friday', 'Finance', 'Review'],
      ['New vendor setup', 'Collect tax form before first payment', 'Ops', 'Draft'],
    ]
  ),
  maintenancelog: spec(
    'tracker',
    'repair',
    'repairs',
    'Add repair',
    ['Open', 'Scheduled', 'Done'],
    ['Equipment', 'Service note', 'Cost'],
    [
      ['Walk-in cooler', 'Compressor noise - technician booked', '$340', 'Scheduled'],
      ['Delivery van brakes', 'Pads replaced - inspection passed', '$620', 'Done'],
      ['Espresso machine gasket', 'Leak reported by morning shift', '$85', 'Open'],
    ]
  ),
  visitorflow: spec(
    'portal',
    'visitor',
    'visitors',
    'Add visitor',
    ['Expected', 'On site', 'Signed out'],
    ['Visitor', 'Host note', 'Badge'],
    [
      ['Maya Chen', 'Meeting with finance - desk 2', 'V-104', 'On site'],
      ['Devon Price', 'Interview panel - 10am', 'V-108', 'Expected'],
      ['Sam Rivera', 'Vendor visit - signed out 3:20', 'V-097', 'Signed out'],
    ]
  ),
  hiringpipeline: spec(
    'planner',
    'candidate',
    'candidates',
    'Add candidate',
    ['Applied', 'Interview', 'Offer'],
    ['Candidate', 'Role note', 'Stage owner'],
    [
      ['Maya Chen - Product Designer', 'Portfolio strong - panel scheduled', 'Design', 'Interview'],
      ['Devon Price - Support Lead', 'Offer approved - call Friday', 'Support', 'Offer'],
      ['Priya Shah - Account Executive', 'Reviewed application - phone screen next', 'Sales', 'Applied'],
    ]
  ),
  interviewkit: spec(
    'studio',
    'interview kit',
    'interview kits',
    'Add kit',
    ['Draft', 'Review', 'Approved'],
    ['Role brief', 'Focus area', 'Format'],
    [
      ['Product Designer', 'Portfolio walk-through and collaboration', 'Panel guide', 'Draft'],
      ['Support Lead', 'De-escalation and coaching questions', 'Scorecard', 'Review'],
      ['Account Executive', 'Discovery role-play and closing', 'Approved kit', 'Approved'],
    ]
  ),
  perkspulse: spec(
    'inbox',
    'perk idea',
    'perk ideas',
    'Add idea',
    ['New', 'Reviewed', 'Summarized'],
    ['Perk idea', 'Team note', 'Votes'],
    [
      ['Four-day summer weeks', 'Loved by support and design', '38', 'New'],
      ['Wellness stipend', 'Requests for gym and therapy cover', '27', 'Reviewed'],
      ['Learning budget', 'Summary shared with people team', '21', 'Summarized'],
    ]
  ),
  'timeoff-calendar': spec(
    'planner',
    'leave request',
    'leave requests',
    'Add request',
    ['Requested', 'Approved', 'Scheduled'],
    ['Team member', 'Leave note', 'Dates'],
    [
      ['Maya Chen', 'Family trip - approved by Dana', 'Jun 14 - Jun 21', 'Approved'],
      ['Devon Price', 'Conference travel - overlaps launch', 'Jul 3 - Jul 5', 'Requested'],
      ['Sam Rivera', 'Long weekend - coverage confirmed', 'Aug 11 - Aug 14', 'Scheduled'],
    ]
  ),
  'onboarding-journey': spec(
    'workspace',
    'new-hire task',
    'new-hire tasks',
    'Add task',
    ['Todo', 'In progress', 'Done'],
    ['New-hire task', 'Owner note', 'Due'],
    [
      ['Send welcome email', 'Includes first-week schedule', 'Day 1', 'Done'],
      ['Set up payroll and accounts', 'Waiting on laptop delivery', 'Day 2', 'In progress'],
      ['Schedule first-week check-ins', 'Three 15-minute sessions', 'Day 5', 'Todo'],
    ]
  ),
  coursecraft: spec(
    'showcase',
    'course module',
    'course modules',
    'Add module',
    ['Open', 'Waitlist', 'Full'],
    ['Course module', 'Lesson note', 'Price'],
    [
      ['Visual Design Basics', 'Six lessons - small cohort', '$149', 'Open'],
      ['Intro to SQL', 'Waitlist open for new cohort', '$99', 'Waitlist'],
      ['Freelance Finance', 'Live workshop - 12 seats filled', '$79', 'Full'],
    ]
  ),
  'studymap-planner': spec(
    'planner',
    'study task',
    'study tasks',
    'Add study task',
    ['This week', 'Next up', 'Done'],
    ['Study task', 'Resource note', 'Checkpoint'],
    [
      ['Read chapters 1-3', 'Make one-page summary', 'Quiz Friday', 'This week'],
      ['Practice problem set A', 'Focus on integration by parts', 'Review Sunday', 'Next up'],
      ['Mock exam section', 'Completed with notes', 'Score 82 percent', 'Done'],
    ]
  ),
  quizforge: spec(
    'studio',
    'quiz',
    'quizzes',
    'Add quiz',
    ['Draft', 'Testing', 'Published'],
    ['Source notes', 'Difficulty', 'Format'],
    [
      ['Cell structure quiz', 'Ten multiple-choice and two short answers', 'Middle school', 'Draft'],
      ['Spanish travel verbs', 'Short-answer translation prompts', 'Beginner', 'Testing'],
      ['US civics check', 'Answer key attached for teachers', 'Review', 'Published'],
    ]
  ),
  readingcircle: spec(
    'workspace',
    'book note',
    'book notes',
    'Add book note',
    ['Reading', 'Discussing', 'Finished'],
    ['Book note', 'Chapter prompt', 'Leader'],
    [
      ['Chapter 4 - memory and place', 'Prompt: Which object carries the theme?', 'Maya', 'Discussing'],
      ['Chapter 5 - the letter', 'Collect member reflections before Sunday', 'Devon', 'Reading'],
      ['Final notes - ending', 'Archive with meeting recap', 'Sam', 'Finished'],
    ]
  ),
  tutormatch: spec(
    'portal',
    'student',
    'students',
    'Add student',
    ['New', 'Matched', 'Booked'],
    ['Student', 'Subject and budget', 'Schedule'],
    [
      ['Maya - Algebra 2', 'Twice weekly - budget $45 per hour', 'Tue and Thu evenings', 'Matched'],
      ['Devon - Physics', 'Test prep - weekends only', 'Sat mornings', 'Booked'],
      ['Priya - Essay writing', 'Monthly review - flexible budget', 'Weekday afternoons', 'New'],
    ]
  ),
  languagedrill: spec(
    'studio',
    'drill card',
    'drill cards',
    'Add drill card',
    ['New', 'Practicing', 'Mastered'],
    ['Word or phrase', 'Language', 'Example'],
    [
      ['la ventana', 'Window - Spanish', 'Abre la ventana, por favor.', 'Practicing'],
      ['el mercado', 'Market - Spanish', 'Vamos al mercado temprano.', 'New'],
      ['aprender', 'To learn - Spanish', 'Quiero aprender espanol.', 'Mastered'],
    ]
  ),
  parentportal: spec(
    'portal',
    'update',
    'updates',
    'Add update',
    ['New', 'Acknowledged', 'Upcoming'],
    ['Update', 'Class note', 'Date'],
    [
      ['Field trip permission', 'Grade 3 - museum visit', 'Oct 18', 'New'],
      ['Picture day reminder', 'Uniform optional - order forms online', 'Oct 22', 'Acknowledged'],
      ['Report card pickup', 'Parent-teacher window opens', 'Nov 3', 'Upcoming'],
    ]
  ),
  'mealprep-mate': spec(
    'planner',
    'meal',
    'meals',
    'Add meal',
    ['Planned', 'Prepped', 'Made'],
    ['Meal', 'Recipe note', 'Servings'],
    [
      ['Lemon chicken bowls', 'Prep rice and vegetables Sunday', '4 servings', 'Prepped'],
      ['Black bean soup', 'Freeze two portions for Thursday', '6 servings', 'Planned'],
      ['Overnight oats', 'Made with berries and almonds', '3 servings', 'Made'],
    ]
  ),
  pantrychef: spec(
    'studio',
    'recipe idea',
    'recipe ideas',
    'Add recipe idea',
    ['Saved', 'Try soon', 'Favorite'],
    ['Pantry items', 'Dietary note', 'Cuisine'],
    [
      ['Chickpea and spinach curry', 'Pantry staples - swap yogurt for coconut', 'Vegetarian', 'Try soon'],
      ['Crispy potato tacos', 'Use leftover tortillas and lime', 'Quick dinner', 'Favorite'],
      ['Tomato egg noodles', 'Add chili oil and scallions', '15 minutes', 'Saved'],
    ]
  ),
  restaurantwaitlist: spec(
    'inbox',
    'party',
    'parties',
    'Add party',
    ['Waiting', 'Table ready', 'Seated'],
    ['Party', 'Quote note', 'Size'],
    [
      ['Lauren - patio preferred', 'Quoted 20 minutes - notified by text', '4 guests', 'Table ready'],
      ['Miguel - birthday dinner', 'Quoted 35 minutes - high chair needed', '6 guests', 'Waiting'],
      ['Sam - bar seating', 'Seated at 7:15', '2 guests', 'Seated'],
    ]
  ),
  'localmenu-board': spec(
    'showcase',
    'menu item',
    'menu items',
    'Add menu item',
    ['Available', 'Special', 'Sold out'],
    ['Menu item', 'Dietary note', 'Price'],
    [
      ['Roasted squash toast', 'Vegetarian - seasonal special', '$14', 'Special'],
      ['Miso mushroom ramen', 'Vegan broth - house noodles', '$18', 'Available'],
      ['Olive oil cake', 'Sold out for today', '$9', 'Sold out'],
    ]
  ),
  'deliveryroute-planner': spec(
    'planner',
    'stop',
    'stops',
    'Add stop',
    ['Queued', 'On route', 'Delivered'],
    ['Stop', 'Driver note', 'Window'],
    [
      ['Harbor Coffee - 12 boxes', 'Driver Maya - load rear door first', '9:00 - 10:00 AM', 'On route'],
      ['Cedar Clinic - cold pack', 'Leave with front desk', '10:30 - 11:30 AM', 'Queued'],
      ['Atlas Fitness - 4 boxes', 'Delivered and signed by Sam', '11:30 AM', 'Delivered'],
    ]
  ),
  fitnesschallenge: spec(
    'tracker',
    'challenge team',
    'challenge teams',
    'Add team',
    ['Active', 'At risk', 'Complete'],
    ['Team', 'Activity note', 'Points'],
    [
      ['Morning Milers', '42 km logged - 3 days left', '820', 'Active'],
      ['Core Club', 'Need two more check-ins this week', '610', 'At risk'],
      ['Stair Squad', 'Finished 30-day challenge', '1200', 'Complete'],
    ]
  ),
  habitstack: spec(
    'tracker',
    'habit',
    'habits',
    'Add habit',
    ['Done today', 'Due', 'Streak'],
    ['Habit', 'Trigger note', 'Streak'],
    [
      ['Morning stretch', 'After brushing teeth - 10 minutes', '12 days', 'Done today'],
      ['Read one chapter', 'Before bed - phone in kitchen', '8 days', 'Due'],
      ['Evening walk', 'After dinner with Maya', '21 days', 'Streak'],
    ]
  ),
  symptomjournal: spec(
    'tracker',
    'symptom entry',
    'symptom entries',
    'Add entry',
    ['Mild', 'Moderate', 'Severe'],
    ['Symptom', 'Trigger note', 'Duration'],
    [
      ['Headache', 'After screen-heavy afternoon - hydrated', '2 hours', 'Moderate'],
      ['Sinus pressure', 'Woke up with rain front', '4 hours', 'Mild'],
      ['Fatigue', 'Late night - worked until midnight', 'All day', 'Severe'],
    ]
  ),
  'therapynotes-organizer': spec(
    'workspace',
    'session note',
    'session notes',
    'Add session note',
    ['Draft', 'Signed', 'Shared'],
    ['Session note', 'Goal note', 'Client code'],
    [
      ['Session 14 - coping plan', 'Client practiced grounding exercise', 'C-104', 'Draft'],
      ['Goal review - sleep routine', 'Progress steady - keep two anchors', 'C-104', 'Signed'],
      ['Check-in summary', 'Shared with client before next visit', 'C-108', 'Shared'],
    ]
  ),
  'workout-video-coach': spec(
    'studio',
    'form review',
    'form reviews',
    'Add form review',
    ['New', 'Reviewed', 'Shared'],
    ['Exercise clip', 'Focus cue', 'Client'],
    [
      ['Squat depth check', 'Knees tracking inward - cue band above knees', 'Form review', 'Reviewed'],
      ['Pull-up progression', 'Add slow negatives - three sets', 'Drill plan', 'New'],
      ['Deadlift setup', 'Bar drift noted - share side view notes', 'Feedback notes', 'Shared'],
    ]
  ),
  'medication-reminder': spec(
    'tracker',
    'medication',
    'medications',
    'Add medication',
    ['Taken', 'Due', 'Missed'],
    ['Medication', 'Schedule note', 'Dose'],
    [
      ['Vitamin D3', 'Morning with breakfast', '1 capsule', 'Taken'],
      ['Allergy tablet', 'Evening - caregiver reminder', '10 mg', 'Due'],
      ['Blood pressure refill', 'Missed afternoon dose - call caregiver', '5 mg', 'Missed'],
    ]
  ),
  'climbing-logbook': spec(
    'tracker',
    'route',
    'routes',
    'Add route',
    ['Sent', 'Flashed', 'Projecting'],
    ['Route', 'Session note', 'Grade'],
    [
      ['Cave Arete', 'Cave gym - new personal best', 'V5', 'Flashed'],
      ['Slab Traverse', 'Working heel hook at move four', 'V4', 'Projecting'],
      ['Sunny Overhang', 'Warm-up route - clean send', 'V3', 'Sent'],
    ]
  ),
  sleepwinddown: spec(
    'planner',
    'wind-down step',
    'wind-down steps',
    'Add step',
    ['Tonight', 'Done', 'Review'],
    ['Step', 'Routine note', 'Minutes'],
    [
      ['Dim screens and lights', 'Phone charges in kitchen', '15 min', 'Tonight'],
      ['Warm shower and stretch', 'Keep room cool', '20 min', 'Done'],
      ['Review quality score', 'Three calm nights in a row', '5 min', 'Review'],
    ]
  ),
  'pethealth-log': spec(
    'tracker',
    'pet health record',
    'pet health records',
    'Add record',
    ['Current', 'Due', 'Overdue'],
    ['Pet', 'Health note', 'Date'],
    [
      ['Biscuit - rabies booster', 'Vet confirmed - certificate filed', 'Mar 12', 'Current'],
      ['Miso - dental checkup', 'Book yearly cleaning', 'Apr 08', 'Due'],
      ['Biscuit - flea treatment', 'Missed monthly dose', 'Mar 30', 'Overdue'],
    ]
  ),
  'plantcare-calendar': spec(
    'planner',
    'plant care task',
    'plant care tasks',
    'Add care task',
    ['Needs care', 'Scheduled', 'Done'],
    ['Plant', 'Care note', 'When'],
    [
      ['Monstera - east window', 'Water when top soil is dry', 'Tuesday', 'Needs care'],
      ['Basil - kitchen sill', 'Trim and feed with compost', 'Thursday', 'Scheduled'],
      ['Snake plant', 'Repotted and root checked', 'Today', 'Done'],
    ]
  ),
  wardrobemixer: spec(
    'studio',
    'outfit',
    'outfits',
    'Add outfit',
    ['Saved', 'Try soon', 'Worn'],
    ['Outfit brief', 'Weather note', 'Occasion'],
    [
      ['Rainy office day', 'Trench coat, cream knit, dark jeans', 'Light rain - 58F', 'Worn'],
      ['Weekend brunch', 'Linen shirt, relaxed denim, white sneakers', 'Sunny - 68F', 'Try soon'],
      ['Client dinner', 'Blazer, silk top, tailored trousers', 'Cool evening - 55F', 'Saved'],
    ]
  ),
  'homemaintenance-hub': spec(
    'tracker',
    'maintenance chore',
    'maintenance chores',
    'Add chore',
    ['Upcoming', 'Due', 'Done'],
    ['Chore', 'Service note', 'When'],
    [
      ['Replace HVAC filter', 'Filter size 20x25 - two spare on shelf', 'Apr 15', 'Upcoming'],
      ['Clean dryer vent', 'Book contractor before summer', 'This week', 'Due'],
      ['Patch garage trim', 'Fixed and painted with Sam', 'Mar 20', 'Done'],
    ]
  ),
  giftloop: spec(
    'planner',
    'gift plan',
    'gift plans',
    'Add gift plan',
    ['Idea', 'Bought', 'Given'],
    ['Person', 'Gift idea', 'Occasion'],
    [
      ['Maya - birthday', 'Ceramic planters and tea set', 'May 18', 'Idea'],
      ['Devon - housewarming', 'Potted olive tree card', 'Apr 02', 'Bought'],
      ['Sam - graduation', 'Leather notebook - wrapped', 'May 30', 'Given'],
    ]
  ),
  bookmarkbrain: spec(
    'directory',
    'bookmark',
    'bookmarks',
    'Add bookmark',
    ['Inbox', 'Read', 'Starred'],
    ['Link title', 'Summary note', 'Tag'],
    [
      ['Designing calm dashboards', 'Notes on hierarchy and empty states', 'Design', 'Starred'],
      ['Pricing pages that open well', 'Clear tier names beat feature grids', 'Marketing', 'Read'],
      ['Small team incident reviews', 'Blameless timelines and follow-ups', 'Operations', 'Inbox'],
    ]
  ),
  neighborhoodboard: spec(
    'directory',
    'notice',
    'notices',
    'Add notice',
    ['New', 'Published', 'Pinned'],
    ['Notice', 'Neighborhood note', 'Category'],
    [
      ['Street cleanup on Saturday', 'Meet at the park gate at 9am', 'Events', 'Pinned'],
      ['Library book sale', 'Donations welcome through Friday', 'Events', 'Published'],
      ['Lost tabby near Oak Street', 'Friendly male - call after 5pm', 'Alerts', 'New'],
    ]
  ),
  volunteerroster: spec(
    'planner',
    'volunteer role',
    'volunteer roles',
    'Add role',
    ['Open', 'Filled', 'Completed'],
    ['Role', 'Volunteer note', 'Shift'],
    [
      ['Registration table', 'Maya and Devon on morning shift', 'Sat 8am - 12pm', 'Filled'],
      ['Food pickup driver', 'Need one driver with a hatchback', 'Sat 11am', 'Open'],
      ['Clean-up crew', 'Completed with four volunteers', 'Sat 4pm', 'Completed'],
    ]
  ),
  'clubdues-tracker': spec(
    'tracker',
    'member',
    'members',
    'Add member',
    ['Paid', 'Pending', 'Overdue'],
    ['Member', 'Dues note', 'Amount'],
    [
      ['Maya Chen', 'Annual membership - card on file', '$120', 'Paid'],
      ['Devon Price', 'Spring dues - reminder sent', '$120', 'Pending'],
      ['Sam Rivera', 'Event fee from March', '$45', 'Overdue'],
    ]
  ),
  'studygroup-finder': spec(
    'directory',
    'study group',
    'study groups',
    'Add group',
    ['Open', 'Active', 'Full'],
    ['Group', 'Course and style', 'Meets'],
    [
      ['Algorithms study pod', 'CS 301 - whiteboard practice', 'Tue 7pm UTC', 'Open'],
      ['Organic chemistry lab prep', 'Small group - in person', 'Wed 5pm', 'Full'],
      ['Spanish conversation circle', 'Mixed levels - video call', 'Sun 10am', 'Active'],
    ]
  ),
  'communityalert-bot': spec(
    'inbox',
    'alert',
    'alerts',
    'Add alert',
    ['Draft', 'Approved', 'Sent'],
    ['Alert', 'Moderator note', 'Severity'],
    [
      ['Flood watch for creek trail', 'Weather alert - avoid low crossings', 'High', 'Approved'],
      ['Power outage on Oak Street', 'Utility estimates two hours - send update', 'Medium', 'Sent'],
      ['Heat advisory this afternoon', 'Draft waiting for moderator review', 'High', 'Draft'],
    ]
  ),
  landlordledger: spec(
    'tracker',
    'property',
    'properties',
    'Add property',
    ['Leased', 'Vacant', 'Due'],
    ['Property', 'Lease note', 'Rent'],
    [
      ['14 Oak Street - Unit A', 'Lease ends Aug 31 - tenant happy', '$2,400', 'Leased'],
      ['8 Pine Road - Unit B', 'New lease starts May 1', '$1,950', 'Vacant'],
      ['22 River Lane', 'Rent due Friday - reminder queued', '$2,150', 'Due'],
    ]
  ),
  'propertytour-scheduler': spec(
    'portal',
    'tour request',
    'tour requests',
    'Add tour request',
    ['New', 'Scheduled', 'Confirmed'],
    ['Buyer', 'Listing note', 'Slot'],
    [
      ['Maya Chen', 'Pre-approved - wants natural light', 'Sat 11:00 AM', 'Scheduled'],
      ['Devon Price', 'Second visit with partner', 'Sun 2:00 PM', 'Confirmed'],
      ['Priya Shah', 'Asked about school district', 'Tue 5:30 PM', 'New'],
    ]
  ),
  renovationestimator: spec(
    'calculator',
    'estimate',
    'estimates',
    'Save estimate',
    ['Estimate', 'Approved', 'Draft'],
    ['Base budget', 'Contingency', 'Currency'],
    [
      ['Kitchen refresh', 'Cabinets, counters, and lighting', '$38,500', 'Estimate'],
      ['Primary bath update', 'Walk-in shower and vanity', '$22,400', 'Approved'],
      ['Backsplash only', 'Tile and install allowance', '$3,800', 'Draft'],
    ],
    { operation: 'add', metric: 'Estimated project total', inputs: ['32000', '6500'] }
  ),
  neighborhoodcomps: spec(
    'directory',
    'comparable',
    'comparables',
    'Add comparable',
    ['Active', 'Pending', 'Sold'],
    ['Property', 'Comparable note', 'Price'],
    [
      ['418 Maple Avenue', 'Three bed ranch - updated kitchen', '$482,000', 'Active'],
      ['207 Cedar Court', 'Same school zone - needs roof', '$455,000', 'Pending'],
      ['93 Willow Lane', 'Sold 12 days ago - pool', '$510,000', 'Sold'],
    ]
  ),
  'leaseq-a': spec(
    'studio',
    'lease answer',
    'lease answers',
    'Add answer',
    ['Answered', 'Escalated', 'Reviewed'],
    ['Tenant question', 'Answer style', 'Lease'],
    [
      ['Can I sublet my room?', 'Clause 8 allows written approval only', 'Section 8.2', 'Answered'],
      ['Who fixes the water heater?', 'Landlord responsibility - urgent repair', 'Section 5.1', 'Escalated'],
      ['When is rent due?', 'First day of month - five day grace', 'Section 3.1', 'Reviewed'],
    ]
  ),
  'contractclause-finder': spec(
    'workspace',
    'clause',
    'clauses',
    'Add clause',
    ['To review', 'Flagged', 'Approved'],
    ['Contract', 'Clause note', 'Section'],
    [
      ['Master services agreement', 'Auto-renews for two years unless notice', 'Section 12.3', 'Flagged'],
      ['Vendor addendum', 'Liability cap set at fees paid', 'Section 9', 'Approved'],
      ['Mutual NDA', 'Check non-solicit definition', 'Section 4', 'To review'],
    ]
  ),
  'legalintake-desk': spec(
    'portal',
    'intake request',
    'intake requests',
    'Add intake request',
    ['New', 'Conflict check', 'Booked'],
    ['Potential client', 'Matter note', 'Urgency'],
    [
      ['Maya Chen', 'Commercial lease review - no conflict found', 'This week', 'Booked'],
      ['Devon Price', 'Partnership dispute - conflict form pending', 'Urgent', 'Conflict check'],
      ['Priya Shah', 'Trademark filing question', 'Next month', 'New'],
    ]
  ),
  mattertracker: spec(
    'dashboard',
    'matter',
    'matters',
    'Add matter',
    ['Open', 'Waiting', 'Closed'],
    ['Matter', 'Deadline note', 'Owner'],
    [
      ['Harbor Coffee lease', 'Response due Apr 18 - owner Maya', 'Active', 'Open'],
      ['Atlas Fitness vendor deal', 'Waiting on counterparty redlines', 'Review', 'Waiting'],
      ['Cedar Clinic entity cleanup', 'Closing checklist complete', 'Closed', 'Closed'],
    ]
  ),
  policydiff: spec(
    'workspace',
    'policy section',
    'policy sections',
    'Add section',
    ['Draft', 'Reviewed', 'Approved'],
    ['Policy version', 'Change note', 'Section'],
    [
      ['Privacy policy v4', 'Updated retention window from 24 to 12 months', 'Data retention', 'Reviewed'],
      ['Security policy v2', 'Added annual access review', 'Access control', 'Draft'],
      ['Vendor policy v3', 'Approved with new breach notice timing', 'Incident response', 'Approved'],
    ]
  ),
  compliancecalendar: spec(
    'planner',
    'filing',
    'filings',
    'Add filing',
    ['Upcoming', 'Due soon', 'Filed'],
    ['Filing', 'Owner note', 'Due date'],
    [
      ['Annual report - State', 'Owner Maya - portal login ready', 'Apr 30', 'Upcoming'],
      ['Sales tax return - Q1', 'Numbers reconciled - submit Friday', 'Apr 20', 'Due soon'],
      ['Business license renewal', 'Filed and receipt saved', 'Mar 31', 'Filed'],
    ]
  ),
  tripcanvas: spec(
    'planner',
    'stop or booking',
    'stops and bookings',
    'Add stop',
    ['Idea', 'Booked', 'Planned'],
    ['Stop or booking', 'Day note', 'Day'],
    [
      ['Morning hike - Monte Verde trail', 'Start early - bring water', 'Day 2', 'Planned'],
      ['Cafe Aurora lunch', 'Walk-in only - cash helpful', 'Day 2', 'Idea'],
      ['Harbor inn - two nights', 'Confirmation saved in notes', 'Day 1', 'Booked'],
    ]
  ),
  'localguide-ai': spec(
    'studio',
    'guide stop',
    'guide stops',
    'Add stop',
    ['Draft', 'Review', 'Published'],
    ['Neighborhood brief', 'Vibe', 'Stop count'],
    [
      ['Coffee and bookshops walk', 'Three quiet stops within one mile', 'Slow morning', 'Draft'],
      ['Mural and gallery loop', 'Six stops - best light after 4pm', 'Creative afternoon', 'Review'],
      ['Late-night noodles route', 'Two stops plus a cocktail bar', 'Local night out', 'Published'],
    ]
  ),
  'flightdeal-watcher': spec(
    'tracker',
    'route watch',
    'route watches',
    'Add route watch',
    ['Watching', 'Target hit', 'Booked'],
    ['Route', 'Fare note', 'Price'],
    [
      ['AUS to LIS - June', 'One stop - flexible dates around June 12', '$640', 'Watching'],
      ['JFK to NRT - October', 'Nonstop - dropped under target', '$780', 'Target hit'],
      ['ORD to CDG - May', 'Booked on aisle seat', '$590', 'Booked'],
    ]
  ),
  retreatplanner: spec(
    'calculator',
    'retreat plan',
    'retreat plans',
    'Save retreat plan',
    ['Draft', 'Confirming', 'Booked'],
    ['Attendees', 'Cost per person', 'Currency'],
    [
      ['Cedar Lodge weekend', 'Two nights - includes meals', '$18,000', 'Draft'],
      ['Coast House fall session', 'Deposit sent - 22 guests', '$14,500', 'Confirming'],
      ['Pine Camp team week', 'Final payment made', '$16,200', 'Booked'],
    ],
    { operation: 'multiply', metric: 'Total retreat budget', inputs: ['24', '750'] }
  ),
  'packinglist-ai': spec(
    'workspace',
    'packing item',
    'packing items',
    'Add item',
    ['Missing', 'Packed', 'Ready'],
    ['Packing item', 'Reason note', 'Bag'],
    [
      ['Rain shell', 'Showers expected on day two', 'Day bag', 'Packed'],
      ['Passport and copies', 'International departure - keep separate', 'Carry on', 'Ready'],
      ['Trail shoes', 'Hiking on day three', 'Checked bag', 'Missing'],
    ]
  ),
  'devdoc-search': spec(
    'directory',
    'doc page',
    'doc pages',
    'Add doc page',
    ['Draft', 'Stable', 'Deprecated'],
    ['Doc page', 'Example note', 'Version'],
    [
      ['Authentication quickstart', 'Bearer token curl example included', 'v2.4', 'Stable'],
      ['Webhook signatures', 'Node and Python verification snippets', 'v2.0', 'Deprecated'],
      ['Rate limit headers', 'Draft page waiting for review', 'v2.5', 'Draft'],
    ]
  ),
  'pr-review-queue': spec(
    'inbox',
    'pull request',
    'pull requests',
    'Add pull request',
    ['New', 'In review', 'Approved'],
    ['Pull request', 'Risk note', 'Size'],
    [
      ['#412 Add webhook retries', 'Touches queue worker and tests', '12 files', 'New'],
      ['#409 Fix invoice rounding', 'Small change - needs one approval', '3 files', 'In review'],
      ['#405 Update onboarding copy', 'Approved by design and product', '6 files', 'Approved'],
    ]
  ),
  incidentpostmortem: spec(
    'workspace',
    'postmortem section',
    'postmortem sections',
    'Add section',
    ['Draft', 'Reviewed', 'Published'],
    ['Postmortem section', 'Finding note', 'Severity'],
    [
      ['Timeline and impact', 'Checkout errors for 18 minutes - 240 affected', 'Sev 2', 'Draft'],
      ['Root cause and detection', 'Expired cache key - alert fired after 9 minutes', 'Sev 2', 'Reviewed'],
      ['Action items', 'Add cache health check - owner Maya', 'Follow-up', 'Published'],
    ]
  ),
  'api-mock-studio': spec(
    'studio',
    'mock endpoint',
    'mock endpoints',
    'Add endpoint',
    ['Draft', 'Saved', 'Shared'],
    ['Endpoint brief', 'Response note', 'Method'],
    [
      ['GET /v1/customers', 'List response with two sample records', 'JSON', 'Saved'],
      ['POST /v1/webhooks/test', 'Returns accepted event with id', 'JSON', 'Draft'],
      ['GET /health', 'Shared URL with mobile team', 'JSON', 'Shared'],
    ]
  ),
  deploydiff: spec(
    'dashboard',
    'deployment',
    'deployments',
    'Add deployment',
    ['Preview', 'Changed', 'Live'],
    ['Release', 'Diff note', 'Environment'],
    [
      ['release-2026-04-12', '3 files changed - checkout and API', 'Production', 'Live'],
      ['release-2026-04-12-rc', 'Waiting for smoke checks', 'Preview', 'Preview'],
      ['release-2026-04-10', 'Header fix and copy update', 'Production', 'Changed'],
    ]
  ),
  croncanary: spec(
    'dashboard',
    'scheduled job',
    'scheduled jobs',
    'Add job',
    ['Healthy', 'Missed', 'Failing'],
    ['Job', 'Schedule note', 'Last run'],
    [
      ['nightly-invoice-sync', 'Expected every day at 2am UTC', '2:01 AM', 'Healthy'],
      ['hourly-plan-credits', 'No run recorded for 3:00 UTC', '1:02 AM', 'Missed'],
      ['weekly-digest', 'Timeout after 30 seconds', 'Mon 8:00 AM', 'Failing'],
    ]
  ),
  'statuspage-builder': spec(
    'workspace',
    'status update',
    'status updates',
    'Add update',
    ['Draft', 'Monitoring', 'Resolved'],
    ['Status update', 'Service note', 'Service'],
    [
      ['API latency elevated', 'Monitoring us-east gateway after upstream fix', 'API', 'Monitoring'],
      ['Scheduled database maintenance', 'Draft notice for Sunday 2am UTC', 'Database', 'Draft'],
      ['Webhooks delayed', 'Resolved - backlog cleared', 'Webhooks', 'Resolved'],
    ]
  ),
  sqlexplainer: spec(
    'studio',
    'query review',
    'query reviews',
    'Add query review',
    ['Draft', 'Reviewed', 'Saved'],
    ['Query snippet', 'Concern', 'Engine'],
    [
      ['Slow orders query', 'Missing index on customer_id and created_at', 'Postgres', 'Reviewed'],
      ['Duplicate customer join', 'Fan-out caused inflated totals', 'Postgres', 'Draft'],
      ['Report rollup query', 'Suggested covering index on status', 'MySQL', 'Saved'],
    ]
  ),
  'uxcopy-clinic': spec(
    'studio',
    'copy review',
    'copy reviews',
    'Add copy review',
    ['Flagged', 'Edited', 'Approved'],
    ['Interface copy', 'Concern', 'Screen'],
    [
      ['Invalid input. Error 422.', 'Too technical - say what to fix', 'Signup form', 'Flagged'],
      ['Save changes', 'Clear action - keep as is', 'Settings', 'Approved'],
      ['Are you sure you want to proceed?', 'Vague confirmation - name the action', 'Delete dialog', 'Edited'],
    ]
  ),
  'headline-splitter': spec(
    'studio',
    'headline',
    'headlines',
    'Add headline',
    ['Draft', 'Testing', 'Winner'],
    ['Landing brief', 'Angle', 'Format'],
    [
      ['Close your books before lunch', 'Speed and calm for small teams', 'Benefit headline', 'Winner'],
      ['Invoices that follow up for you', 'Automation for freelancers', 'Outcome headline', 'Testing'],
      ['Bookkeeping without the busywork', 'Simple monthly pricing', 'Short headline', 'Draft'],
    ]
  ),
  'coloraccess-auditor': spec(
    'calculator',
    'color pair',
    'color pairs',
    'Save check',
    ['Pass', 'Needs fix', 'Reviewed'],
    ['Foreground hex', 'Background hex', 'Pair name'],
    [
      ['Body text on white', 'Primary paragraph on page background', '13.9:1', 'Pass'],
      ['Muted text on white', 'Captions and helper text', '4.6:1', 'Pass'],
      ['Button text on lime', 'Low contrast on focused action', '2.1:1', 'Needs fix'],
    ],
    { operation: 'contrast', metric: 'Contrast ratio', inputs: ['#1e293b', '#ffffff'] }
  ),
  'screenshot-critic': spec(
    'studio',
    'screenshot review',
    'screenshot reviews',
    'Add review',
    ['New', 'Reviewed', 'Shared'],
    ['Screenshot brief', 'Focus area', 'Flow'],
    [
      ['Checkout mobile review', 'Hierarchy clear - tighten spacing above CTA', 'Mobile flow', 'Reviewed'],
      ['Pricing page desktop', 'Plan cards need stronger contrast', 'Landing', 'New'],
      ['Onboarding empty state', 'Add example data and clear next step', 'First run', 'Shared'],
    ]
  ),
  storefrontlookbook: spec(
    'showcase',
    'look item',
    'look items',
    'Add look item',
    ['Available', 'Featured', 'Low stock'],
    ['Look item', 'Story note', 'Price'],
    [
      ['Linen resort shirt', 'Coastal weekend look - tagged in story one', '$88', 'Featured'],
      ['Woven market tote', 'Limited run of 40 - handmade', '$64', 'Low stock'],
      ['Canvas weekender', 'Core collection - ships in 2 days', '$145', 'Available'],
    ]
  ),
  'returns-concierge': spec(
    'portal',
    'return request',
    'return requests',
    'Add return request',
    ['New', 'Approved', 'Refunded'],
    ['Order', 'Return note', 'Reason'],
    [
      ['Order #4812', 'Damaged item - label emailed', 'Damaged', 'Approved'],
      ['Order #4799', 'Return received - refund issued', 'Wrong size', 'Refunded'],
      ['Order #4855', 'Shoppers waiting for policy check', 'Changed mind', 'New'],
    ]
  ),
  'productlaunch-os': spec(
    'dashboard',
    'launch task',
    'launch tasks',
    'Add task',
    ['Todo', 'On track', 'Shipped'],
    ['Launch task', 'Owner note', 'Channel'],
    [
      ['Finalize launch page', 'Copy approved - waiting on screenshots', 'Website', 'On track'],
      ['Schedule announcement email', 'Send Tuesday at 10am', 'Email', 'Todo'],
      ['Press and partner kit', 'Shipped to eight partners', 'Partners', 'Shipped'],
    ]
  ),
};

export function foundingSpecFor(appId: string): FoundingAppSpec | null {
  return Object.prototype.hasOwnProperty.call(FOUNDING_APP_SPECS, appId)
    ? (FOUNDING_APP_SPECS[appId] ?? null)
    : null;
}
