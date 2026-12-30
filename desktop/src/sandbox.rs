use super::{logon, supervisor::{Action, supervise}};
use std::{env, path::Path, sync::mpsc, thread, time::Duration};

// 試験実行ファイルだけに含める。通常の cargo test とホスト上では実行しない。
#[test]
#[ignore]
fn resident_in_guest() {
    assert_eq!(env::var("USERNAME").unwrap(), "BoardProbe");
    assert!(Path::new(r"C:\Tests\guest.mjs").is_file());
    assert!(Path::new(r"C:\Input\verify.exe").is_file());
    assert_eq!(logon::registered(), Ok(false));
    logon::set(true).unwrap();
    logon::set(true).unwrap();
    assert_eq!(logon::registered(), Ok(true));
    logon::set(false).unwrap();
    assert_eq!(logon::registered(), Ok(false));

    let port = std::net::TcpListener::bind(("127.0.0.1", 47831)).unwrap();
    let (tx, rx) = mpsc::channel();
    let (states, messages) = mpsc::channel();
    let handle = thread::spawn(move || {
        supervise(rx, |status| states.send(status.to_owned()).unwrap());
    });
    let read = || messages.recv_timeout(Duration::from_secs(30)).unwrap();
    assert_eq!(read(), "起動しています");
    assert_eq!(read(), "ポートが使用中です");
    drop(port);
    tx.send(Action::Retry).unwrap();
    assert_eq!(read(), "起動しています");
    assert_eq!(read(), "起動済み（この PC のみ）");
    tx.send(Action::Quit).unwrap();
    assert_eq!(read(), "終了しています");
    handle.join().unwrap();
}
