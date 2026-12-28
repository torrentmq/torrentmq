import { TorrentPeer, type TorrentSeeder } from "./index";

const peer = new TorrentPeer();
const seeder: TorrentSeeder = peer.seeder();
