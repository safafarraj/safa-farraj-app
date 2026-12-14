-- GitHub's own schedule for the sync is unreliable (gaps of 12 hours seen on 14.12): start it at least once an hour from here.
-- The sync itself decides what to read (daily full refresh after 05:00, schedules every 6 h, alerts on time).
select cron.schedule('ifa-sync-hourly', '7 * * * *', $$ select dispatch_sync_now(); $$);
