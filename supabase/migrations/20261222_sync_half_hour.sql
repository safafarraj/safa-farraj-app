-- the sync runs every half hour (it reads the schedules every 30 minutes Wed–Sat, every 2 hours otherwise)
select cron.unschedule('ifa-sync-hourly');
select cron.schedule('ifa-sync-hourly', '7,37 * * * *', $$ select dispatch_sync_now(); $$);
