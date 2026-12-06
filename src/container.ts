import type { DatabaseSync } from 'node:sqlite';
import type { Api } from 'grammy';
import { createDatabase } from './database/db';
import { UsersRepository } from './database/repositories/users.repo';
import { PropertiesRepository } from './database/repositories/properties.repo';
import { CanonicalListingRepository } from './database/repositories/canonical-listing.repo';
import { FiltersRepository } from './database/repositories/filters.repo';
import { FavoritesRepository } from './database/repositories/favorites.repo';
import { MetricsRepository } from './database/repositories/metrics.repo';
import { AnalyticsRepository } from './database/repositories/analytics.repo';
import { NotifierService } from './services/notifier';
import { AlertService } from './services/alert.service';
import { MatcherService } from './modules/matcher/matcher';
import { IngestionService } from './modules/parser/ingestor';
import { NLSearchService } from './services/nl-search.service';
import { LinkVerifierService } from './services/link-verifier.service';
import { TrackedLinksRepository } from './database/repositories/tracked-links.repo';
import { SourceIngestionRepository } from './database/repositories/source-ingestion.repo';
import { RepostClusteringService } from './modules/parser/repost-clustering';
import { CanonicalShadowService } from './modules/parser/canonical-dedupe';
import { ListingIdentityRepository } from './database/repositories/listing-identity.repo';
import { InterestsRepository } from './database/repositories/interests.repo';
import { CanonicalReportsRepository } from './database/repositories/canonical-reports.repo';
import { CanonicalAlertsRepository } from './database/repositories/canonical-alerts.repo';
import { CanonicalAlertsService } from './services/canonical-alerts.service';
import { CanonicalReviewAlertsRepository } from './database/repositories/canonical-review-alerts.repo';
import { CanonicalReviewAlertsService } from './services/canonical-review-alerts.service';
import { WeeklySourceReportService, buildWeeklySourceReport } from './services/weekly-source-report.service';
import { brightDataControlPath } from './services/brightdata-job-control';
import { env } from './config/env';

export interface AppContainer {
  db: DatabaseSync;
  usersRepo: UsersRepository;
  propertiesRepo: PropertiesRepository;
  canonicalListingRepo: CanonicalListingRepository;
  listingIdentityRepo: ListingIdentityRepository;
  canonicalReportsRepo: CanonicalReportsRepository;
  canonicalAlertsRepo: CanonicalAlertsRepository;
  canonicalAlertsService: CanonicalAlertsService;
  canonicalReviewAlertsRepo: CanonicalReviewAlertsRepository;
  canonicalReviewAlertsService: CanonicalReviewAlertsService;
  weeklySourceReportService: WeeklySourceReportService;
  filtersRepo: FiltersRepository;
  favoritesRepo: FavoritesRepository;
  metricsRepo: MetricsRepository;
  analyticsRepo: AnalyticsRepository;
  notifierService: NotifierService;
  matcherService: MatcherService;
  ingestionService: IngestionService;
  alertService: AlertService;
  nlSearchService: NLSearchService;
  linkVerifierService: LinkVerifierService;
  trackedLinksRepo: TrackedLinksRepository;
  sourceIngestionRepo: SourceIngestionRepository;
  interestsRepo: InterestsRepository;
}

export interface CreateContainerOptions {
  dbPath?: string;
  api?: Api;
  db?: DatabaseSync;
}

/**
 * Composition root: instantiates and wires all dependencies hierarchically.
 */
export function createContainer(options?: CreateContainerOptions): AppContainer {
  const db = options?.db ?? createDatabase(options?.dbPath);
  const usersRepo = new UsersRepository(db);
  const propertiesRepo = new PropertiesRepository(db);
  const canonicalListingRepo = new CanonicalListingRepository(db);
  const listingIdentityRepo = new ListingIdentityRepository(db);
  const canonicalReportsRepo = new CanonicalReportsRepository(db);
  const canonicalAlertsRepo = new CanonicalAlertsRepository(db);
  const canonicalReviewAlertsRepo = new CanonicalReviewAlertsRepository(db);
  const filtersRepo = new FiltersRepository(db);
  const favoritesRepo = new FavoritesRepository(db);
  const metricsRepo = new MetricsRepository(db);
  const analyticsRepo = new AnalyticsRepository(db);
  const notifierService = new NotifierService(options?.api);
  const alertService = new AlertService(options?.api);
  const recipient = env.WEEKLY_SOURCE_REPORT_ENABLED ? env.WEEKLY_SOURCE_REPORT_RECIPIENT_ID : undefined;
  const weeklySourceReportService = new WeeklySourceReportService(db, recipient ? [recipient] : [],
    (id, body) => alertService.sendWeeklySourceReport(id, body),
    deadline => buildWeeklySourceReport(db, deadline, brightDataControlPath()));
  const matcherService = new MatcherService(filtersRepo, usersRepo, propertiesRepo, notifierService,
    canonicalListingRepo);
  const canonicalAlertsService = new CanonicalAlertsService(canonicalAlertsRepo, canonicalListingRepo, matcherService, notifierService);
  const canonicalReviewAlertsService = new CanonicalReviewAlertsService(canonicalReviewAlertsRepo, alertService);
  const sourceIngestionRepo = new SourceIngestionRepository(db);
  const interestsRepo = new InterestsRepository(db);
  const ingestionService = new IngestionService(propertiesRepo, matcherService, alertService, sourceIngestionRepo,
    new RepostClusteringService(db), new CanonicalShadowService(db));
  const nlSearchService = new NLSearchService(propertiesRepo, analyticsRepo);
  const linkVerifierService = new LinkVerifierService(propertiesRepo, alertService);
  linkVerifierService.setIngestionService(ingestionService);
  const trackedLinksRepo = new TrackedLinksRepository(db);

  const container = {
    db,
    usersRepo,
    propertiesRepo,
    canonicalListingRepo,
    listingIdentityRepo,
    canonicalReportsRepo,
    canonicalAlertsRepo,
    canonicalAlertsService,
    canonicalReviewAlertsRepo,
    canonicalReviewAlertsService,
    weeklySourceReportService,
    filtersRepo,
    favoritesRepo,
    metricsRepo,
    analyticsRepo,
    notifierService,
    matcherService,
    ingestionService,
    alertService,
    nlSearchService,
    linkVerifierService,
    trackedLinksRepo,
    sourceIngestionRepo,
    interestsRepo,
  } as AppContainer;

  return container;
}
