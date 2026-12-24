import type { ProjectType } from './types';

/**
 * The Founding 100 launch catalog. Each of the first 100 subscribers can claim
 * one free app. Every app needs bring-your-own integration keys, stored as
 * encrypted ForgePilot app secrets, so no platform key pays for subscriber use.
 */
export const FOUNDING_APP_LIMIT = 100;

const INTEGRATION_CATALOG = {
  OPENAI_API_KEY: {
    label: 'OpenAI',
    setupUrl: 'https://platform.openai.com/api-keys',
  },
  ANTHROPIC_API_KEY: {
    label: 'Anthropic',
    setupUrl: 'https://console.anthropic.com/settings/keys',
  },
  STRIPE_SECRET_KEY: {
    label: 'Stripe',
    setupUrl: 'https://dashboard.stripe.com/apikeys',
  },
  RESEND_API_KEY: {
    label: 'Resend',
    setupUrl: 'https://resend.com/api-keys',
  },
  SLACK_BOT_TOKEN: {
    label: 'Slack',
    setupUrl: 'https://api.slack.com/apps',
  },
  NOTION_API_KEY: {
    label: 'Notion',
    setupUrl: 'https://www.notion.so/my-integrations',
  },
  AIRTABLE_API_KEY: {
    label: 'Airtable',
    setupUrl: 'https://airtable.com/create/tokens',
  },
  GOOGLE_MAPS_API_KEY: {
    label: 'Google Maps Platform',
    setupUrl: 'https://console.cloud.google.com/google/maps-apis/credentials',
  },
  GITHUB_TOKEN: {
    label: 'GitHub',
    setupUrl: 'https://github.com/settings/tokens',
  },
  SHOPIFY_ACCESS_TOKEN: {
    label: 'Shopify',
    setupUrl: 'https://shopify.dev/docs/apps/build/authentication-authorization/access-tokens',
  },
  SHOPIFY_STORE_DOMAIN: {
    label: 'Shopify store domain',
    setupUrl: 'https://help.shopify.com/en/manual/domains',
  },
  TWILIO_AUTH_TOKEN: {
    label: 'Twilio auth token',
    setupUrl: 'https://console.twilio.com',
  },
  TWILIO_ACCOUNT_SID: {
    label: 'Twilio account SID',
    setupUrl: 'https://console.twilio.com',
  },
  TWILIO_FROM_NUMBER: {
    label: 'Twilio sender number',
    setupUrl: 'https://console.twilio.com/us1/develop/phone-numbers/manage/incoming',
  },
  TWILIO_TO_NUMBER: {
    label: 'Twilio recipient number',
    setupUrl: 'https://console.twilio.com/us1/develop/phone-numbers/manage/verified',
  },
  HUBSPOT_API_KEY: {
    label: 'HubSpot',
    setupUrl: 'https://app.hubspot.com/private-apps',
  },
  ZENDESK_API_KEY: {
    label: 'Zendesk API token',
    setupUrl: 'https://support.zendesk.com/hc/en-us/articles/4408889192858',
  },
  ZENDESK_SUBDOMAIN: {
    label: 'Zendesk subdomain',
    setupUrl: 'https://support.zendesk.com/hc/en-us/articles/4408889192858',
  },
  ZENDESK_EMAIL: {
    label: 'Zendesk agent email',
    setupUrl: 'https://support.zendesk.com/hc/en-us/articles/4408889192858',
  },
  QUICKBOOKS_ACCESS_TOKEN: {
    label: 'QuickBooks access token',
    setupUrl: 'https://developer.intuit.com/app/developer/myapps',
  },
  QUICKBOOKS_REALM_ID: {
    label: 'QuickBooks company ID',
    setupUrl: 'https://developer.intuit.com/app/developer/myapps',
  },
  XERO_CLIENT_ID: {
    label: 'Xero client id',
    setupUrl: 'https://developer.xero.com/myapps',
  },
  XERO_CLIENT_SECRET: {
    label: 'Xero',
    setupUrl: 'https://developer.xero.com/myapps',
  },
  OPENWEATHER_API_KEY: {
    label: 'OpenWeather',
    setupUrl: 'https://home.openweathermap.org/api_keys',
  },
  TAVILY_API_KEY: {
    label: 'Tavily',
    setupUrl: 'https://app.tavily.com/home',
  },
  DEEPGRAM_API_KEY: {
    label: 'Deepgram',
    setupUrl: 'https://console.deepgram.com',
  },
  ELEVENLABS_API_KEY: {
    label: 'ElevenLabs',
    setupUrl: 'https://elevenlabs.io/app/settings/api-keys',
  },
  CAL_COM_API_KEY: {
    label: 'Cal.com',
    setupUrl: 'https://app.cal.com/settings/developer/api-keys',
  },
  DISCORD_BOT_TOKEN: {
    label: 'Discord',
    setupUrl: 'https://discord.com/developers/applications',
  },
  CLOUDINARY_API_SECRET: {
    label: 'Cloudinary API secret',
    setupUrl: 'https://console.cloudinary.com/settings/api-keys',
  },
  CLOUDINARY_CLOUD_NAME: {
    label: 'Cloudinary cloud name',
    setupUrl: 'https://console.cloudinary.com/settings/api-keys',
  },
  CLOUDINARY_API_KEY: {
    label: 'Cloudinary API key',
    setupUrl: 'https://console.cloudinary.com/settings/api-keys',
  },
  ALGOLIA_ADMIN_KEY: {
    label: 'Algolia admin key',
    setupUrl: 'https://dashboard.algolia.com/account/api-keys',
  },
  ALGOLIA_APPLICATION_ID: {
    label: 'Algolia application ID',
    setupUrl: 'https://dashboard.algolia.com/account/api-keys',
  },
  POSTHOG_API_KEY: {
    label: 'PostHog personal API key',
    setupUrl: 'https://us.posthog.com/settings/user-api-keys',
  },
  LINEAR_API_KEY: {
    label: 'Linear',
    setupUrl: 'https://linear.app/settings/api',
  },
  VERCEL_TOKEN: {
    label: 'Vercel',
    setupUrl: 'https://vercel.com/account/tokens',
  },
  SUPABASE_SERVICE_ROLE_KEY: {
    label: 'Supabase',
    setupUrl: 'https://supabase.com/dashboard/project/_/settings/api-keys',
  },
  MAILCHIMP_API_KEY: {
    label: 'Mailchimp',
    setupUrl: 'https://us1.admin.mailchimp.com/account/api/',
  },
} as const;

export type FoundingIntegrationEnvVar = keyof typeof INTEGRATION_CATALOG;

export interface FoundingIntegration {
  envVar: string;
  label: string;
  setupUrl: string;
}

export interface FoundingAppBlueprint {
  id: string;
  number: number;
  name: string;
  category: string;
  tagline: string;
  /** Plain description of what the app does, without key names or prompts. */
  summary: string;
  projectType: ProjectType;
  prompt: string;
  integrations: readonly FoundingIntegration[];
}

interface FoundingAppInput {
  name: string;
  category: string;
  projectType: ProjectType;
  tagline: string;
  build: string;
  keys: readonly FoundingIntegrationEnvVar[];
}

const FOUNDING_APP_INPUTS: readonly FoundingAppInput[] = [
  {
    name: 'InvoicePilot',
    category: 'Finance',
    projectType: 'fullstack-web-app',
    tagline: 'Send branded invoices, track payment status, and chase overdue bills.',
    build: 'Build an invoice workspace with line items, tax, payment status, PDF export, and overdue payment reminders.',
    keys: ['STRIPE_SECRET_KEY', 'RESEND_API_KEY'],
  },
  {
    name: 'ReceiptSorter',
    category: 'Finance',
    projectType: 'ai-powered-app',
    tagline: 'Turn receipt photos and PDFs into categorized expense reports.',
    build: 'Build a receipt inbox that extracts merchant, date, total, and tax, groups expenses by category, and exports monthly reports.',
    keys: ['OPENAI_API_KEY', 'SUPABASE_SERVICE_ROLE_KEY'],
  },
  {
    name: 'CashflowCompass',
    category: 'Finance',
    projectType: 'business-ops-dashboard',
    tagline: 'Forecast 13-week cashflow from invoices, bills, and recurring costs.',
    build: 'Build a cashflow dashboard that compares booked invoices against scheduled bills, shows weekly runway, and flags shortfall weeks.',
    keys: ['QUICKBOOKS_REALM_ID', 'QUICKBOOKS_ACCESS_TOKEN', 'XERO_CLIENT_ID', 'XERO_CLIENT_SECRET'],
  },
  {
    name: 'SubscriptionSentry',
    category: 'Finance',
    projectType: 'fullstack-web-app',
    tagline: 'Track SaaS subscriptions, renewal dates, and upcoming price changes.',
    build: 'Build a subscription tracker with renewal reminders, owner fields, cost totals, and cancellation checklists.',
    keys: ['STRIPE_SECRET_KEY'],
  },
  {
    name: 'TaxVault Organizer',
    category: 'Finance',
    projectType: 'fullstack-web-app',
    tagline: 'Collect deductible documents and export a clean tax-season packet.',
    build: 'Build a tax document vault with categories, deduction notes, missing-item checks, and a printable year-end packet.',
    keys: ['SUPABASE_SERVICE_ROLE_KEY'],
  },
  {
    name: 'QuoteBuilder Pro',
    category: 'Sales',
    projectType: 'fullstack-web-app',
    tagline: 'Create polished quotes, get approval, and convert accepted work to invoices.',
    build: 'Build a quote builder with reusable service blocks, optional add-ons, approval status, expiry dates, and invoice-ready totals.',
    keys: ['STRIPE_SECRET_KEY', 'RESEND_API_KEY'],
  },
  {
    name: 'LeadHeat Ranker',
    category: 'Sales',
    projectType: 'ai-powered-app',
    tagline: 'Score inbound leads by fit and engagement signals.',
    build: 'Build a lead scoring workspace that ranks leads, explains each score, and highlights the next best sales action.',
    keys: ['OPENAI_API_KEY', 'HUBSPOT_API_KEY'],
  },
  {
    name: 'FollowUp Rhythm',
    category: 'Sales',
    projectType: 'fullstack-web-app',
    tagline: 'Sequence personal follow-ups and stop when a prospect replies.',
    build: 'Build a follow-up planner with templated touches, due dates, reply tracking, and a per-prospect timeline.',
    keys: ['RESEND_API_KEY', 'HUBSPOT_API_KEY'],
  },
  {
    name: 'ProposalPilot',
    category: 'Sales',
    projectType: 'ai-powered-app',
    tagline: 'Draft tailored proposals from discovery notes and approved service blocks.',
    build: 'Build a proposal composer that turns discovery notes into scope, milestones, pricing, and assumptions with an approval step.',
    keys: ['OPENAI_API_KEY', 'NOTION_API_KEY'],
  },
  {
    name: 'CallNotes CRM Sync',
    category: 'Sales',
    projectType: 'ai-powered-app',
    tagline: 'Summarize sales calls and sync next steps to the CRM.',
    build: 'Build a call review tool that transcribes recordings, extracts objections and next steps, and prepares CRM updates.',
    keys: ['DEEPGRAM_API_KEY', 'HUBSPOT_API_KEY'],
  },
  {
    name: 'SupportTriage Board',
    category: 'Support',
    projectType: 'business-ops-dashboard',
    tagline: 'Prioritize support tickets by urgency, sentiment, and customer tier.',
    build: 'Build a support triage board with priority scoring, SLA timers, ticket grouping, and assignment notes.',
    keys: ['ZENDESK_SUBDOMAIN', 'ZENDESK_EMAIL', 'ZENDESK_API_KEY', 'OPENAI_API_KEY'],
  },
  {
    name: 'HelpCenter Composer',
    category: 'Support',
    projectType: 'ai-powered-app',
    tagline: 'Turn solved tickets into reusable help articles with review.',
    build: 'Build a help-center editor that drafts articles from resolved tickets, suggests related links, and tracks review status.',
    keys: ['ZENDESK_SUBDOMAIN', 'ZENDESK_EMAIL', 'ZENDESK_API_KEY', 'OPENAI_API_KEY'],
  },
  {
    name: 'RefundRadar',
    category: 'Support',
    projectType: 'fullstack-web-app',
    tagline: 'Check refund requests against policy and route approvals.',
    build: 'Build a refund desk with eligibility checks, approval notes, customer replies, and refund status tracking.',
    keys: ['STRIPE_SECRET_KEY', 'SLACK_BOT_TOKEN'],
  },
  {
    name: 'Onboarding Checklists',
    category: 'Support',
    projectType: 'saas-starter',
    tagline: 'Guide customers through milestones with shared checklists.',
    build: 'Build a customer onboarding portal with milestone checklists, owner assignments, reminders, and completion reports.',
    keys: ['HUBSPOT_API_KEY', 'RESEND_API_KEY'],
  },
  {
    name: 'LiveChat Coach',
    category: 'Support',
    projectType: 'ai-powered-app',
    tagline: 'Suggest support replies from approved help-center content.',
    build: 'Build a live-chat assistant that suggests replies, cites help articles, and lets agents accept or edit drafts.',
    keys: ['OPENAI_API_KEY', 'ZENDESK_SUBDOMAIN', 'ZENDESK_EMAIL', 'ZENDESK_API_KEY'],
  },
  {
    name: 'CampaignCanvas',
    category: 'Marketing',
    projectType: 'fullstack-web-app',
    tagline: 'Plan multi-channel campaigns on a calendar with budgets and approvals.',
    build: 'Build a campaign planner with channel calendars, budget totals, approval states, and task ownership.',
    keys: ['NOTION_API_KEY', 'SLACK_BOT_TOKEN'],
  },
  {
    name: 'AdCopy Lab',
    category: 'Marketing',
    projectType: 'ai-powered-app',
    tagline: 'Generate and compare ad variants from a product brief.',
    build: 'Build an ad-copy studio that writes variants for several audiences, scores clarity, and tracks chosen winners.',
    keys: ['OPENAI_API_KEY', 'POSTHOG_API_KEY'],
  },
  {
    name: 'SocialPulse Calendar',
    category: 'Marketing',
    projectType: 'fullstack-web-app',
    tagline: 'Plan social posts, captions, and campaign status in one calendar.',
    build: 'Build a social content calendar with draft captions, channel tags, review states, and weekly summaries.',
    keys: ['AIRTABLE_API_KEY', 'RESEND_API_KEY'],
  },
  {
    name: 'LandingPage Rater',
    category: 'Marketing',
    projectType: 'ai-powered-app',
    tagline: 'Review landing pages for clarity, proof, and conversion blockers.',
    build: 'Build a landing-page review tool that checks positioning, social proof, offer clarity, and calls to action with a scored report.',
    keys: ['OPENAI_API_KEY', 'TAVILY_API_KEY'],
  },
  {
    name: 'NewsletterStudio',
    category: 'Marketing',
    projectType: 'blog-content-site',
    tagline: 'Compose, schedule, and archive newsletter issues.',
    build: 'Build a newsletter workspace with issue drafts, reusable sections, subscriber feedback notes, and a public archive.',
    keys: ['RESEND_API_KEY', 'MAILCHIMP_API_KEY'],
  },
  {
    name: 'BrandVoice Guard',
    category: 'Marketing',
    projectType: 'ai-powered-app',
    tagline: 'Check drafts against a brand tone guide and rewrite risky phrases.',
    build: 'Build a brand voice checker that scores drafts, flags off-brand language, and suggests edits with reasons.',
    keys: ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY'],
  },
  {
    name: 'LocalSEO Grid',
    category: 'Marketing',
    projectType: 'fullstack-web-app',
    tagline: 'Track local search visibility and review trends by service area.',
    build: 'Build a local visibility tracker with service-area notes, search visibility rankings, review themes, and weekly action lists.',
    keys: ['GOOGLE_MAPS_API_KEY', 'TAVILY_API_KEY'],
  },
  {
    name: 'EventInvite Engine',
    category: 'Events',
    projectType: 'sales-funnel',
    tagline: 'Collect RSVPs, send reminders, and manage guest lists.',
    build: 'Build an event RSVP funnel with ticket tiers, guest details, reminder messages, and an attendee export.',
    keys: ['RESEND_API_KEY', 'STRIPE_SECRET_KEY'],
  },
  {
    name: 'ConferenceSchedule Builder',
    category: 'Events',
    projectType: 'fullstack-web-app',
    tagline: 'Build multi-track agendas with speaker and room constraints.',
    build: 'Build a conference agenda planner with tracks, rooms, speaker conflicts, session lengths, and a publishable schedule.',
    keys: ['NOTION_API_KEY', 'RESEND_API_KEY'],
  },
  {
    name: 'WeddingSeat Planner',
    category: 'Events',
    projectType: 'fullstack-web-app',
    tagline: 'Arrange wedding seating charts with guest groups and table limits.',
    build: 'Build a seating-chart planner with guest groups, table capacities, drag-free assignment controls, and conflict warnings.',
    keys: ['AIRTABLE_API_KEY'],
  },
  {
    name: 'TicketCheckIn',
    category: 'Events',
    projectType: 'fullstack-web-app',
    tagline: 'Sell tickets, scan check-ins, and show live attendance.',
    build: 'Build a ticketing desk with ticket types, order records, check-in codes, duplicate-entry checks, and attendance totals.',
    keys: ['STRIPE_SECRET_KEY', 'SUPABASE_SERVICE_ROLE_KEY'],
  },
  {
    name: 'SpeakerKit',
    category: 'Events',
    projectType: 'ai-powered-app',
    tagline: 'Generate speaker bios, session blurbs, and promotion packets.',
    build: 'Build a speaker kit writer that turns notes into bios, session descriptions, short promo blurbs, and an approval checklist.',
    keys: ['OPENAI_API_KEY', 'NOTION_API_KEY'],
  },
  {
    name: 'FreelanceFlow',
    category: 'Operations',
    projectType: 'saas-starter',
    tagline: 'Run clients, projects, time entries, and invoices in one studio OS.',
    build: 'Build a freelance operations app with client records, project budgets, time entries, invoices, and payment status.',
    keys: ['STRIPE_SECRET_KEY', 'QUICKBOOKS_REALM_ID', 'QUICKBOOKS_ACCESS_TOKEN'],
  },
  {
    name: 'VendorVault',
    category: 'Operations',
    projectType: 'business-ops-dashboard',
    tagline: 'Track vendor contracts, renewals, contacts, and spending.',
    build: 'Build a vendor dashboard with contract dates, renewal alerts, owner contacts, spending totals, and risk notes.',
    keys: ['NOTION_API_KEY', 'SLACK_BOT_TOKEN'],
  },
  {
    name: 'InventoryLoop',
    category: 'Operations',
    projectType: 'business-ops-dashboard',
    tagline: 'Track stock levels, reorder points, and purchase orders.',
    build: 'Build a small-warehouse inventory console with stock counts, reorder alerts, supplier orders, and receiving logs.',
    keys: ['AIRTABLE_API_KEY', 'SHOPIFY_STORE_DOMAIN', 'SHOPIFY_ACCESS_TOKEN'],
  },
  {
    name: 'ShiftSwap Board',
    category: 'Operations',
    projectType: 'fullstack-web-app',
    tagline: 'Publish shifts, request swaps, and approve schedule changes.',
    build: 'Build a shift-scheduling board with swap requests, coverage checks, manager approvals, and schedule notices.',
    keys: ['SLACK_BOT_TOKEN', 'RESEND_API_KEY'],
  },
  {
    name: 'SOP Library',
    category: 'Operations',
    projectType: 'blog-content-site',
    tagline: 'Publish searchable standard procedures with owners and review dates.',
    build: 'Build a procedure library with step-by-step pages, owner fields, review dates, search, and revision history.',
    keys: ['NOTION_API_KEY'],
  },
  {
    name: 'MaintenanceLog',
    category: 'Operations',
    projectType: 'fullstack-web-app',
    tagline: 'Log repairs, schedules, and service history with photo notes.',
    build: 'Build an equipment maintenance log with repair records, service schedules, photo attachments, and cost history.',
    keys: ['CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET', 'RESEND_API_KEY'],
  },
  {
    name: 'VisitorFlow',
    category: 'Operations',
    projectType: 'fullstack-web-app',
    tagline: 'Register office visitors, print badges, and notify hosts.',
    build: 'Build a visitor check-in app with host notifications, badge details, sign-out tracking, and daily visitor logs.',
    keys: ['RESEND_API_KEY', 'SLACK_BOT_TOKEN'],
  },
  {
    name: 'HiringPipeline',
    category: 'HR',
    projectType: 'saas-starter',
    tagline: 'Track candidates, interview feedback, and offer stages.',
    build: 'Build an applicant pipeline with stages, interview scheduling, scorecards, offer notes, and team comments.',
    keys: ['RESEND_API_KEY', 'CAL_COM_API_KEY'],
  },
  {
    name: 'InterviewKit',
    category: 'HR',
    projectType: 'ai-powered-app',
    tagline: 'Create structured interview guides and scorecards from a job description.',
    build: 'Build an interview kit generator that produces role questions, rubrics, follow-ups, and a scheduling step.',
    keys: ['OPENAI_API_KEY', 'CAL_COM_API_KEY'],
  },
  {
    name: 'PerksPulse',
    category: 'HR',
    projectType: 'fullstack-web-app',
    tagline: 'Collect perk preferences and summarize benefits feedback.',
    build: 'Build a benefits feedback app with perk voting, anonymous comments, category totals, and a team summary.',
    keys: ['AIRTABLE_API_KEY', 'SLACK_BOT_TOKEN'],
  },
  {
    name: 'TimeOff Calendar',
    category: 'HR',
    projectType: 'fullstack-web-app',
    tagline: 'Manage leave requests, balances, and team calendars.',
    build: 'Build a time-off manager with balances, request approvals, overlap warnings, and a shared team calendar.',
    keys: ['CAL_COM_API_KEY', 'SLACK_BOT_TOKEN'],
  },
  {
    name: 'Onboarding Journey',
    category: 'HR',
    projectType: 'saas-starter',
    tagline: 'Run new-hire tasks, document sign-off, and first-week check-ins.',
    build: 'Build a new-hire onboarding hub with task lists, document sign-off, first-week check-ins, and progress views.',
    keys: ['NOTION_API_KEY', 'RESEND_API_KEY'],
  },
  {
    name: 'CourseCraft',
    category: 'Education',
    projectType: 'saas-starter',
    tagline: 'Create lessons, quizzes, and cohort progress reports.',
    build: 'Build a small-course platform with lesson pages, quizzes, cohort rosters, progress reports, and enrollment status.',
    keys: ['STRIPE_SECRET_KEY', 'SUPABASE_SERVICE_ROLE_KEY'],
  },
  {
    name: 'StudyMap Planner',
    category: 'Education',
    projectType: 'ai-powered-app',
    tagline: 'Turn a syllabus into a weekly study plan with practice questions.',
    build: 'Build a study planner that breaks a syllabus into weekly goals, practice questions, review checkpoints, and progress notes.',
    keys: ['OPENAI_API_KEY', 'NOTION_API_KEY'],
  },
  {
    name: 'QuizForge',
    category: 'Education',
    projectType: 'ai-powered-app',
    tagline: 'Generate graded quizzes from teacher notes and export answer keys.',
    build: 'Build a quiz builder that turns notes into multiple-choice and short-answer questions, scores attempts, and exports answer keys.',
    keys: ['OPENAI_API_KEY', 'RESEND_API_KEY'],
  },
  {
    name: 'ReadingCircle',
    category: 'Education',
    projectType: 'blog-content-site',
    tagline: 'Host book clubs with reading schedules, prompts, and notes.',
    build: 'Build a book-club site with reading schedules, chapter prompts, member notes, and a meeting archive.',
    keys: ['NOTION_API_KEY', 'SLACK_BOT_TOKEN'],
  },
  {
    name: 'TutorMatch',
    category: 'Education',
    projectType: 'sales-funnel',
    tagline: 'Match students with tutors by subject, schedule, and budget.',
    build: 'Build a tutor matching funnel with subject intake, availability selection, budget preferences, and booking confirmation.',
    keys: ['CAL_COM_API_KEY', 'STRIPE_SECRET_KEY'],
  },
  {
    name: 'LanguageDrill',
    category: 'Education',
    projectType: 'ai-powered-app',
    tagline: 'Build daily vocabulary drills with audio pronunciation and spaced review.',
    build: 'Build a language practice app with vocabulary sets, spaced review sessions, pronunciation audio, and streak tracking.',
    keys: ['OPENAI_API_KEY', 'ELEVENLABS_API_KEY'],
  },
  {
    name: 'ParentPortal',
    category: 'Education',
    projectType: 'fullstack-web-app',
    tagline: 'Share classroom updates, permission forms, and event reminders.',
    build: 'Build a classroom family portal with updates, permission forms, event reminders, and acknowledgment tracking.',
    keys: ['RESEND_API_KEY', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM_NUMBER', 'TWILIO_TO_NUMBER'],
  },
  {
    name: 'MealPrep Mate',
    category: 'Food',
    projectType: 'fullstack-web-app',
    tagline: 'Plan weekly meals, build grocery lists, and track prep notes.',
    build: 'Build a weekly meal planner with recipe cards, serving sizes, grocery lists, prep steps, and leftover notes.',
    keys: ['OPENAI_API_KEY'],
  },
  {
    name: 'PantryChef',
    category: 'Food',
    projectType: 'ai-powered-app',
    tagline: 'Suggest recipes from pantry items and dietary preferences.',
    build: 'Build a pantry assistant that lists available ingredients, suggests recipes, explains substitutions, and saves favorites.',
    keys: ['OPENAI_API_KEY'],
  },
  {
    name: 'RestaurantWaitlist',
    category: 'Food',
    projectType: 'fullstack-web-app',
    tagline: 'Manage walk-in waitlists, table estimates, and guest messages.',
    build: 'Build a restaurant waitlist with party sizes, quote times, table readiness, and guest status messages.',
    keys: ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM_NUMBER', 'TWILIO_TO_NUMBER'],
  },
  {
    name: 'LocalMenu Board',
    category: 'Food',
    projectType: 'marketing-website',
    tagline: 'Publish a searchable menu with daily specials and dietary tags.',
    build: 'Build a restaurant menu website with categories, daily specials, dietary filters, photos, and location details.',
    keys: ['CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET', 'GOOGLE_MAPS_API_KEY'],
  },
  {
    name: 'DeliveryRoute Planner',
    category: 'Food',
    projectType: 'business-ops-dashboard',
    tagline: 'Plan local delivery routes, driver loads, and time windows.',
    build: 'Build a local delivery planner with route stops, driver loads, delivery windows, map summaries, and customer notices.',
    keys: ['GOOGLE_MAPS_API_KEY', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM_NUMBER', 'TWILIO_TO_NUMBER'],
  },
  {
    name: 'FitnessChallenge',
    category: 'Health',
    projectType: 'fullstack-web-app',
    tagline: 'Run team fitness challenges with activity logs and leaderboards.',
    build: 'Build a fitness challenge app with activity logging, team leaderboards, goal progress, and weekly recap cards.',
    keys: ['STRIPE_SECRET_KEY', 'RESEND_API_KEY'],
  },
  {
    name: 'HabitStack',
    category: 'Health',
    projectType: 'fullstack-web-app',
    tagline: 'Build habit streaks, reminder schedules, and weekly reflections.',
    build: 'Build a habit tracker with daily check-ins, streaks, reminder settings, weekly reflections, and completion charts.',
    keys: ['RESEND_API_KEY'],
  },
  {
    name: 'SymptomJournal',
    category: 'Health',
    projectType: 'ai-powered-app',
    tagline: 'Log symptoms, spot patterns, and prepare visit summaries.',
    build: 'Build a symptom journal with daily entries, severity and trigger tags, pattern summaries, and a shareable visit recap.',
    keys: ['OPENAI_API_KEY', 'SUPABASE_SERVICE_ROLE_KEY'],
  },
  {
    name: 'TherapyNotes Organizer',
    category: 'Health',
    projectType: 'fullstack-web-app',
    tagline: 'Keep structured session notes, goals, and between-visit check-ins.',
    build: 'Build a session-notes workspace with structured notes, client goals, between-visit check-ins, and exportable summaries.',
    keys: ['SUPABASE_SERVICE_ROLE_KEY', 'RESEND_API_KEY'],
  },
  {
    name: 'Workout Video Coach',
    category: 'Health',
    projectType: 'ai-powered-app',
    tagline: 'Review workout videos and return form cues and drill suggestions.',
    build: 'Build a workout review workspace with video uploads, form feedback, drill suggestions, and progress notes.',
    keys: ['OPENAI_API_KEY', 'CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET'],
  },
  {
    name: 'Medication Reminder',
    category: 'Health',
    projectType: 'fullstack-web-app',
    tagline: 'Schedule medication reminders and log confirmations for caregivers.',
    build: 'Build a medication reminder app with schedules, confirmation logs, caregiver notes, and missed-dose alerts.',
    keys: ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM_NUMBER', 'TWILIO_TO_NUMBER', 'RESEND_API_KEY'],
  },
  {
    name: 'Climbing Logbook',
    category: 'Health',
    projectType: 'blog-content-site',
    tagline: 'Track climbing sessions, routes, grades, and progress notes.',
    build: 'Build a climbing logbook with session entries, route grades, attempts, training notes, and progress charts.',
    keys: ['SUPABASE_SERVICE_ROLE_KEY'],
  },
  {
    name: 'SleepWindDown',
    category: 'Health',
    projectType: 'ai-powered-app',
    tagline: 'Create personalized wind-down routines and track sleep trends.',
    build: 'Build a sleep routine planner with evening check-ins, wind-down steps, quality trends, and gentle reminders.',
    keys: ['OPENAI_API_KEY', 'RESEND_API_KEY'],
  },
  {
    name: 'PetHealth Log',
    category: 'Lifestyle',
    projectType: 'fullstack-web-app',
    tagline: 'Store vaccination records, vet visits, and medication schedules.',
    build: 'Build a pet health log with vaccination records, vet visit notes, medication schedules, and reminder dates.',
    keys: ['RESEND_API_KEY', 'SUPABASE_SERVICE_ROLE_KEY'],
  },
  {
    name: 'PlantCare Calendar',
    category: 'Lifestyle',
    projectType: 'fullstack-web-app',
    tagline: 'Plan watering, feeding, and repotting schedules for houseplants.',
    build: 'Build a houseplant care calendar with watering schedules, feeding tasks, repotting notes, and local weather adjustments.',
    keys: ['OPENWEATHER_API_KEY', 'RESEND_API_KEY'],
  },
  {
    name: 'WardrobeMixer',
    category: 'Lifestyle',
    projectType: 'ai-powered-app',
    tagline: 'Suggest outfits from a wardrobe inventory and local weather.',
    build: 'Build a wardrobe planner with item photos, outfit suggestions, weather-aware recommendations, and wear history.',
    keys: ['OPENAI_API_KEY', 'OPENWEATHER_API_KEY'],
  },
  {
    name: 'HomeMaintenance Hub',
    category: 'Lifestyle',
    projectType: 'fullstack-web-app',
    tagline: 'Track repairs, seasonal chores, warranties, and contractor contacts.',
    build: 'Build a home maintenance hub with recurring chores, repair history, warranty expiry alerts, and contractor contact cards.',
    keys: ['RESEND_API_KEY', 'AIRTABLE_API_KEY'],
  },
  {
    name: 'GiftLoop',
    category: 'Lifestyle',
    projectType: 'fullstack-web-app',
    tagline: 'Remember gift ideas, budgets, and reminder dates for friends and family.',
    build: 'Build a gift planner with person profiles, gift ideas, budgets, purchase status, and occasion reminders.',
    keys: ['STRIPE_SECRET_KEY', 'RESEND_API_KEY'],
  },
  {
    name: 'BookmarkBrain',
    category: 'Lifestyle',
    projectType: 'ai-powered-app',
    tagline: 'Save links, tag them automatically, and ask questions across saved notes.',
    build: 'Build a bookmark library with automatic tags, summaries, full-text search, and question answering across saved links.',
    keys: ['OPENAI_API_KEY', 'TAVILY_API_KEY'],
  },
  {
    name: 'NeighborhoodBoard',
    category: 'Community',
    projectType: 'blog-content-site',
    tagline: 'Publish local announcements, events, and moderated community updates.',
    build: 'Build a neighborhood noticeboard with moderated posts, event listings, category filters, and a weekly digest.',
    keys: ['RESEND_API_KEY'],
  },
  {
    name: 'VolunteerRoster',
    category: 'Community',
    projectType: 'fullstack-web-app',
    tagline: 'Schedule volunteers, track shifts, and send reminders for local events.',
    build: 'Build a volunteer scheduler with role slots, sign-up sheets, shift reminders, and attendance notes.',
    keys: ['CAL_COM_API_KEY', 'RESEND_API_KEY'],
  },
  {
    name: 'ClubDues Tracker',
    category: 'Community',
    projectType: 'fullstack-web-app',
    tagline: 'Collect memberships, dues, and event fees with simple reporting.',
    build: 'Build a club dues tracker with member rosters, payment status, event fees, reminder messages, and income reports.',
    keys: ['STRIPE_SECRET_KEY', 'RESEND_API_KEY'],
  },
  {
    name: 'StudyGroup Finder',
    category: 'Community',
    projectType: 'fullstack-web-app',
    tagline: 'Match classmates into study groups by course, timezone, and meeting style.',
    build: 'Build a study-group matcher with course tags, availability windows, timezone matching, and group meeting schedules.',
    keys: ['CAL_COM_API_KEY', 'RESEND_API_KEY'],
  },
  {
    name: 'CommunityAlert Bot',
    category: 'Community',
    projectType: 'fullstack-web-app',
    tagline: 'Broadcast verified local alerts to Discord with an approval workflow.',
    build: 'Build a community alert console with weather checks, message drafts, moderator approval, and Discord delivery status.',
    keys: ['DISCORD_BOT_TOKEN', 'OPENWEATHER_API_KEY'],
  },
  {
    name: 'LandlordLedger',
    category: 'Real Estate',
    projectType: 'fullstack-web-app',
    tagline: 'Track rent, leases, maintenance requests, and property expenses.',
    build: 'Build a landlord ledger with property records, lease dates, rent status, maintenance tickets, and expense summaries.',
    keys: ['STRIPE_SECRET_KEY', 'RESEND_API_KEY'],
  },
  {
    name: 'PropertyTour Scheduler',
    category: 'Real Estate',
    projectType: 'sales-funnel',
    tagline: 'Let buyers book viewings and receive listing details and reminders.',
    build: 'Build a property tour funnel with listing pages, viewing slots, buyer questions, confirmation notices, and route notes.',
    keys: ['CAL_COM_API_KEY', 'GOOGLE_MAPS_API_KEY'],
  },
  {
    name: 'RenovationEstimator',
    category: 'Real Estate',
    projectType: 'fullstack-web-app',
    tagline: 'Build room-by-room renovation estimates with allowances and timelines.',
    build: 'Build a renovation estimator with room selections, material allowances, labor lines, deposit links, and timeline notes.',
    keys: ['STRIPE_SECRET_KEY', 'CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET'],
  },
  {
    name: 'NeighborhoodComps',
    category: 'Real Estate',
    projectType: 'ai-powered-app',
    tagline: 'Summarize nearby listing data into comparison briefs.',
    build: 'Build a comparable-property brief builder with listing research, adjustment notes, price ranges, and buyer summaries.',
    keys: ['TAVILY_API_KEY', 'OPENAI_API_KEY'],
  },
  {
    name: 'LeaseQ&A',
    category: 'Real Estate',
    projectType: 'ai-powered-app',
    tagline: 'Answer tenant questions from lease clauses with source citations.',
    build: 'Build a lease question tool that stores documents, answers tenant questions with clause citations, and flags unclear terms.',
    keys: ['OPENAI_API_KEY', 'SUPABASE_SERVICE_ROLE_KEY'],
  },
  {
    name: 'ContractClause Finder',
    category: 'Legal',
    projectType: 'ai-powered-app',
    tagline: 'Extract obligations, deadlines, and risky clauses from contracts.',
    build: 'Build a contract review workspace that extracts parties, dates, obligations, renewal terms, and risky clauses with citations.',
    keys: ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY'],
  },
  {
    name: 'LegalIntake Desk',
    category: 'Legal',
    projectType: 'sales-funnel',
    tagline: 'Qualify legal intake requests and schedule consultations safely.',
    build: 'Build a legal intake funnel with conflict questions, matter summaries, consultation booking, and status follow-ups.',
    keys: ['CAL_COM_API_KEY', 'RESEND_API_KEY'],
  },
  {
    name: 'MatterTracker',
    category: 'Legal',
    projectType: 'business-ops-dashboard',
    tagline: 'Track legal matters, deadlines, documents, and client updates.',
    build: 'Build a legal matter dashboard with deadlines, task owners, document notes, and client update history.',
    keys: ['NOTION_API_KEY', 'RESEND_API_KEY'],
  },
  {
    name: 'PolicyDiff',
    category: 'Legal',
    projectType: 'ai-powered-app',
    tagline: 'Compare policy versions and summarize material changes.',
    build: 'Build a policy comparison tool that stores versions, highlights changed sections, summarizes impact, and records approvals.',
    keys: ['OPENAI_API_KEY', 'SUPABASE_SERVICE_ROLE_KEY'],
  },
  {
    name: 'ComplianceCalendar',
    category: 'Legal',
    projectType: 'business-ops-dashboard',
    tagline: 'Track licenses, filings, and compliance deadlines with owners.',
    build: 'Build a compliance calendar with licenses, filing deadlines, owners, evidence notes, and overdue alerts.',
    keys: ['AIRTABLE_API_KEY', 'RESEND_API_KEY'],
  },
  {
    name: 'TripCanvas',
    category: 'Travel',
    projectType: 'fullstack-web-app',
    tagline: 'Plan day-by-day trips with bookings, budgets, and shared decisions.',
    build: 'Build a trip planner with day-by-day stops, bookings, budget totals, map links, and shared voting notes.',
    keys: ['GOOGLE_MAPS_API_KEY', 'OPENAI_API_KEY'],
  },
  {
    name: 'LocalGuide AI',
    category: 'Travel',
    projectType: 'ai-powered-app',
    tagline: 'Create neighborhood walking guides from saved places and travel notes.',
    build: 'Build a local guide builder with saved places, route stops, time estimates, local tips, and a publishable walking guide.',
    keys: ['OPENAI_API_KEY', 'GOOGLE_MAPS_API_KEY'],
  },
  {
    name: 'FlightDeal Watcher',
    category: 'Travel',
    projectType: 'fullstack-web-app',
    tagline: 'Track route price alerts and summarize fare rules for travelers.',
    build: 'Build a route watchlist with target prices, fare notes, alert history, and a short guide for booking decisions.',
    keys: ['TAVILY_API_KEY', 'RESEND_API_KEY'],
  },
  {
    name: 'RetreatPlanner',
    category: 'Travel',
    projectType: 'business-ops-dashboard',
    tagline: 'Plan group retreats with lodging options, budgets, and sign-up sheets.',
    build: 'Build a retreat planner with lodging options, attendee sign-ups, budget totals, room assignments, and payment links.',
    keys: ['CAL_COM_API_KEY', 'STRIPE_SECRET_KEY'],
  },
  {
    name: 'PackingList AI',
    category: 'Travel',
    projectType: 'ai-powered-app',
    tagline: 'Generate packing lists from destination weather, trip length, and plans.',
    build: 'Build a packing-list generator that combines destination weather, trip activities, and luggage limits into a checkable list.',
    keys: ['OPENAI_API_KEY', 'OPENWEATHER_API_KEY'],
  },
  {
    name: 'DevDoc Search',
    category: 'Developer',
    projectType: 'blog-content-site',
    tagline: 'Publish technical docs with search, version tags, and API examples.',
    build: 'Build a developer documentation site with versioned pages, instant search, code examples, and repository sync notes.',
    keys: ['ALGOLIA_APPLICATION_ID', 'ALGOLIA_ADMIN_KEY', 'GITHUB_TOKEN'],
  },
  {
    name: 'PR Review Queue',
    category: 'Developer',
    projectType: 'business-ops-dashboard',
    tagline: 'Prioritize pull requests that need review and show risk signals.',
    build: 'Build a pull-request review dashboard with review queues, changed-file sizes, risk flags, and Slack review reminders.',
    keys: ['GITHUB_TOKEN', 'SLACK_BOT_TOKEN'],
  },
  {
    name: 'IncidentPostmortem',
    category: 'Developer',
    projectType: 'ai-powered-app',
    tagline: 'Turn incident timelines into blameless postmortems with action items.',
    build: 'Build an incident postmortem editor that turns timeline notes into impact, causes, and action items linked to issue tasks.',
    keys: ['OPENAI_API_KEY', 'LINEAR_API_KEY'],
  },
  {
    name: 'API Mock Studio',
    category: 'Developer',
    projectType: 'fullstack-web-app',
    tagline: 'Design mock API endpoints, sample responses, and share test URLs.',
    build: 'Build an API mock studio with endpoint definitions, sample JSON responses, test URL previews, and repository export notes.',
    keys: ['SUPABASE_SERVICE_ROLE_KEY', 'GITHUB_TOKEN'],
  },
  {
    name: 'DeployDiff',
    category: 'Developer',
    projectType: 'fullstack-web-app',
    tagline: 'Compare preview and production deployments and summarize changed files.',
    build: 'Build a deployment comparison console with environment pairs, changed-file summaries, release notes, and rollback notes.',
    keys: ['VERCEL_TOKEN', 'GITHUB_TOKEN'],
  },
  {
    name: 'CronCanary',
    category: 'Developer',
    projectType: 'business-ops-dashboard',
    tagline: 'Monitor scheduled jobs, missed runs, and failure alerts.',
    build: 'Build a cron monitoring dashboard with expected schedules, run history, missed-run alerts, and Slack status messages.',
    keys: ['SLACK_BOT_TOKEN', 'RESEND_API_KEY'],
  },
  {
    name: 'StatusPage Builder',
    category: 'Developer',
    projectType: 'fullstack-web-app',
    tagline: 'Publish service status, maintenance notes, and incident updates.',
    build: 'Build a status page editor with service health states, maintenance notices, incident updates, and subscriber email notices.',
    keys: ['RESEND_API_KEY', 'SUPABASE_SERVICE_ROLE_KEY'],
  },
  {
    name: 'SQLExplainer',
    category: 'Developer',
    projectType: 'ai-powered-app',
    tagline: 'Explain slow SQL queries and suggest safer indexes with examples.',
    build: 'Build a SQL review tool that explains query plans, suggests safer indexes, and stores query examples for later review.',
    keys: ['OPENAI_API_KEY', 'SUPABASE_SERVICE_ROLE_KEY'],
  },
  {
    name: 'UXCopy Clinic',
    category: 'Design',
    projectType: 'ai-powered-app',
    tagline: 'Review interface copy for clarity, tone, and accessibility.',
    build: 'Build a UX copy review tool that scores clarity, tone, and accessibility, then suggests concise replacements.',
    keys: ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY'],
  },
  {
    name: 'Headline Splitter',
    category: 'Design',
    projectType: 'ai-powered-app',
    tagline: 'Generate and rank landing-page headline variants from a brief.',
    build: 'Build a headline testing workspace that writes variants, explains angle differences, and tracks chosen winners.',
    keys: ['OPENAI_API_KEY', 'POSTHOG_API_KEY'],
  },
  {
    name: 'ColorAccess Auditor',
    category: 'Design',
    projectType: 'fullstack-web-app',
    tagline: 'Check color contrast, document fixes, and export accessible palettes.',
    build: 'Build a color accessibility auditor with contrast checks, token pairs, fix notes, and exportable palette files.',
    keys: ['SUPABASE_SERVICE_ROLE_KEY'],
  },
  {
    name: 'Screenshot Critic',
    category: 'Design',
    projectType: 'ai-powered-app',
    tagline: 'Give structured design feedback on uploaded screenshots and flows.',
    build: 'Build a screenshot review tool with annotated feedback, hierarchy and spacing checks, and prioritized improvement notes.',
    keys: ['OPENAI_API_KEY', 'CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET'],
  },
  {
    name: 'StorefrontLookbook',
    category: 'E-commerce',
    projectType: 'marketing-website',
    tagline: 'Publish a shoppable lookbook with product tags and checkout links.',
    build: 'Build a shoppable lookbook site with story sections, product cards, collection tags, and checkout links.',
    keys: ['SHOPIFY_STORE_DOMAIN', 'SHOPIFY_ACCESS_TOKEN', 'STRIPE_SECRET_KEY'],
  },
  {
    name: 'Returns Concierge',
    category: 'E-commerce',
    projectType: 'fullstack-web-app',
    tagline: 'Guide shoppers through returns with eligibility checks and updates.',
    build: 'Build a returns portal with order lookup, policy checks, return reasons, status updates, and customer notices.',
    keys: ['SHOPIFY_STORE_DOMAIN', 'SHOPIFY_ACCESS_TOKEN', 'RESEND_API_KEY'],
  },
  {
    name: 'ProductLaunch OS',
    category: 'E-commerce',
    projectType: 'business-ops-dashboard',
    tagline: 'Coordinate launch tasks, assets, channels, and countdowns.',
    build: 'Build a product launch dashboard with task owners, asset checklists, channel plans, countdown milestones, and team updates.',
    keys: ['NOTION_API_KEY', 'SLACK_BOT_TOKEN'],
  },
];

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function buildPrompt(input: FoundingAppInput): string {
  const keyList = input.keys.map((key) => `process.env.${key}`).join(' and ');
  const providerList = input.keys
    .map((key) => INTEGRATION_CATALOG[key].label)
    .join(' and ');
  return `${input.build} Read the subscriber's own ${providerList} credentials only on the server from ${keyList}. Never put keys in browser code, HTML, logs, or public environment variables.`;
}

export const FOUNDING_APPS: readonly FoundingAppBlueprint[] = FOUNDING_APP_INPUTS.map(
  (input, index) => ({
    id: slugify(input.name),
    number: index + 1,
    name: input.name,
    category: input.category,
    tagline: input.tagline,
    summary: input.build,
    projectType: input.projectType,
    prompt: buildPrompt(input),
    integrations: input.keys.map((envVar) => ({
      envVar,
      ...INTEGRATION_CATALOG[envVar],
    })),
  })
);

export function foundingAppById(id: string): FoundingAppBlueprint | null {
  return FOUNDING_APPS.find((app) => app.id === id) ?? null;
}
