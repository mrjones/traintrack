// Copyright 2018 Google LLC
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//      http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

extern crate reqwest;
extern crate std;

use crate::auth;
use crate::transit_realtime;
use crate::result;

pub struct GcsArchiveOptions {
    pub bucket_name: String,
    pub service_account_email: String,
    pub service_account_key_path: String,
}

// Refresh the cached bearer token this long before it expires.
const TOKEN_REFRESH_MARGIN_SECS: i64 = 5 * 60;

pub struct FeedArchive {
    gcs_options: Option<GcsArchiveOptions>,
    local_archive: std::sync::RwLock<std::collections::HashMap<i32, std::collections::BTreeMap<u64, transit_realtime::FeedMessage>>>,
    // (token, when it was fetched)
    gcs_token: std::sync::Mutex<Option<(String, std::time::Instant)>>,
}

fn token_is_fresh(fetched_at: std::time::Instant, now: std::time::Instant) -> bool {
    let usable_secs = (auth::BEARER_TOKEN_LIFETIME_SECS - TOKEN_REFRESH_MARGIN_SECS) as u64;
    return now.duration_since(fetched_at) < std::time::Duration::from_secs(usable_secs);
}

impl FeedArchive {
    pub fn new(gcs_options: Option<GcsArchiveOptions>) -> FeedArchive {
        match gcs_options {
            Some(ref gcs_options) => info!("New FeedArchive. GCS Bucket: '{}', as {}",
                                           gcs_options.bucket_name, gcs_options.service_account_email),
            None => info!("New FeedArchive, no GCS archiving."),
        }
        return FeedArchive{
            gcs_options: gcs_options,
            local_archive: std::sync::RwLock::new(std::collections::HashMap::new()),
            gcs_token: std::sync::Mutex::new(None),
        }
    }

    pub fn save(&self, feed_id: i32, message: &transit_realtime::FeedMessage) -> result::TTResult<()> {
        let is_new = self.local_save(feed_id, message)?;
        // An unchanged feed would re-upload under the same object name, which
        // costs a write and is refused if the account may only create objects.
        if is_new {
            if let Some(ref gcs_options) = self.gcs_options {
                self.gcs_save(feed_id, message, gcs_options)?;
            }
        }
        return Ok(());
    }

    fn gcs_bearer_token(&self, gcs_options: &GcsArchiveOptions) -> result::TTResult<String> {
        let mut cached = self.gcs_token.lock().unwrap();
        if let Some((ref token, fetched_at)) = *cached {
            if token_is_fresh(fetched_at, std::time::Instant::now()) {
                return Ok(token.clone());
            }
        }
        let token = auth::generate_google_bearer_token(
            &gcs_options.service_account_email,
            &gcs_options.service_account_key_path,
            vec!["https://www.googleapis.com/auth/devstorage.read_write".to_string()])?;
        *cached = Some((token.clone(), std::time::Instant::now()));
        return Ok(token);
    }

    // TODO(mrjones): Proably remove from API?
    #[allow(dead_code)]  // Used in server, but not proxy.
    pub fn local_keys(&self, feed_id: i32) -> Vec<u64> {
        return self.local_archive.read().unwrap().get(&feed_id)
            .map(|feed_archive| feed_archive.keys().cloned().collect())
            .unwrap_or(vec![]);
    }

    #[allow(dead_code)]  // Used in server, but not proxy.
    pub fn local_get(&self, feed_id: i32, key: u64) -> Option<transit_realtime::FeedMessage> {
        return self.local_archive.read().unwrap().get(&feed_id).and_then(|archives| archives.get(&key).map(|a| a.clone()));
    }

    // TODO(mrjones): Do asynchronously on background thread
    fn gcs_save(&self, feed_id: i32, message: &transit_realtime::FeedMessage, gcs_options: &GcsArchiveOptions) -> result::TTResult<()> {
        let token = self.gcs_bearer_token(gcs_options)?;

        let url = format!(
            "https://www.googleapis.com/upload/storage/v1/b/{}/o?uploadType=media&name=ttfeed-{}-{}",
            gcs_options.bucket_name, feed_id, message.header.timestamp());

        let mut buf = vec![];
        use prost::Message;
        message.encode(&mut buf)?;

        let client = reqwest::blocking::Client::new();
        let response = client.post(&url)
            .bearer_auth(token)
            .body(buf)
            .send()?;

        if !response.status().is_success() {
            return Err(result::quick_err(format!(
                "GCS upload of feed {} failed: {} {}",
                feed_id, response.status(), response.text()?).as_ref()));
        }
        return Ok(());
    }

    // Returns whether this feed timestamp was new.
    fn local_save(&self, feed_id: i32, message: &transit_realtime::FeedMessage) -> result::TTResult<bool> {
        let mut local_archive = self.local_archive.write().unwrap();
        let archive_for_feed = local_archive.entry(feed_id).or_insert(
            std::collections::BTreeMap::new());

        let is_new = archive_for_feed.insert(message.header.timestamp(), message.clone()).is_none();
        if archive_for_feed.len() > 10 {
            let oldest_key;
            {
                // TODO(mrjones): There's probably a more Rust-y way to do this?
                let (oldest_key_ref, _) = archive_for_feed.iter().next().unwrap().clone();
                oldest_key = *oldest_key_ref;
            }
            archive_for_feed.remove(&oldest_key);
        }

        return Ok(is_new);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn feed_at(timestamp: u64) -> transit_realtime::FeedMessage {
        let mut feed = transit_realtime::FeedMessage::default();
        feed.header.timestamp = Some(timestamp);
        return feed;
    }

    #[test]
    fn local_save_reports_only_new_timestamps() {
        let archive = FeedArchive::new(None);
        assert!(archive.local_save(1, &feed_at(100)).unwrap());
        assert!(!archive.local_save(1, &feed_at(100)).unwrap());
        assert!(archive.local_save(1, &feed_at(200)).unwrap());
        // Timestamps are tracked per feed.
        assert!(archive.local_save(2, &feed_at(100)).unwrap());
    }

    #[test]
    fn token_is_refreshed_before_it_expires() {
        let fetched_at = std::time::Instant::now();
        let at = |secs| fetched_at + std::time::Duration::from_secs(secs);
        assert!(token_is_fresh(fetched_at, at(0)));
        assert!(token_is_fresh(fetched_at, at(54 * 60)));
        assert!(!token_is_fresh(fetched_at, at(55 * 60)));
    }
}
