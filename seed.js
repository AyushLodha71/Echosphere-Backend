require('dotenv').config()

const { Client, TablesDB, Storage, Query } = require('node-appwrite')
const { InputFile } = require('node-appwrite/file')
const { execFile } = require('child_process')
const util = require('util')
const fs = require('fs')

// promisify execFile so we can await it instead of using callbacks
const execFileAsync = util.promisify(execFile)

const client = new Client()
    .setEndpoint(process.env.APPWRITE_ENDPOINT)
    .setProject(process.env.APPWRITE_PROJECT_ID)
    .setKey(process.env.APPWRITE_API_KEY)

const tablesDB = new TablesDB(client)
const storage = new Storage(client)

const PAGE_SIZE = 100
const DELAY_MS = 3000   // pause between songs so YouTube does not rate limit us

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

// Read every row in the songs table, one page at a time.
// Without an explicit limit, Appwrite only returns the first 25 rows.
async function fetchAllRows() {
    const allRows = []
    let cursor = null

    while (true) {
        const queries = [Query.limit(PAGE_SIZE)]
        if (cursor) queries.push(Query.cursorAfter(cursor))

        const { rows } = await tablesDB.listRows({
            databaseId: process.env.APPWRITE_DATABASE_ID,
            tableId: process.env.APPWRITE_TABLE_ID,
            queries: queries
        })

        allRows.push(...rows)
        if (rows.length < PAGE_SIZE) return allRows
        cursor = rows[rows.length - 1].$id
    }
}

// Upload a file. If an earlier run uploaded it but crashed before updating
// the row, the file ID is already taken (409), so replace the old file.
async function uploadFile(fileId, filePath, fileName) {
    const params = () => ({
        bucketId: process.env.APPWRITE_BUCKET_ID,
        fileId: fileId,
        file: InputFile.fromPath(filePath, fileName)
    })

    try {
        return await storage.createFile(params())
    } catch (err) {
        if (err.code !== 409) throw err
        console.log('File already in storage, replacing it')
        await storage.deleteFile({
            bucketId: process.env.APPWRITE_BUCKET_ID,
            fileId: fileId
        })
        return await storage.createFile(params())
    }
}

async function seedOne(row) {
    const rowId = row.$id
    const youtubeId = rowId.slice('yt_'.length)
    const videoUrl = `https://www.youtube.com/watch?v=${youtubeId}`

    // STEP 1: download audio to temp/
    // yt-dlp skips live streams and files over the 50MB bucket limit
    const downloadArgs = [
        '--remote-components', 'ejs:github',
        '--no-progress',
        '--match-filters', '!is_live',
        '--max-filesize', '50M',
        '-f', '251/140/bestaudio',
        '-o', `temp/${youtubeId}.%(ext)s`,
        videoUrl
    ]

    console.log('Downloading...')
    await execFileAsync('yt-dlp', downloadArgs)

    // find the downloaded file (extension is unknown until yt-dlp picks it)
    const fileName = fs.readdirSync('temp')
        .find(f => f.startsWith(youtubeId) && !f.endsWith('.part'))
    if (!fileName) {
        throw new Error('no file downloaded (live stream or over 50MB?)')
    }
    const filePath = `temp/${fileName}`
    console.log('File on disk:', fileName)

    // STEP 2: get metadata (title, artist, duration)
    // artist falls back to the channel name when YouTube has no artist tag
    const metaArgs = [
        '--remote-components', 'ejs:github',
        '--print', '%(title)s|||%(artist,channel)s|||%(duration)s',
        videoUrl
    ]
    const { stdout } = await execFileAsync('yt-dlp', metaArgs)
    const [title, artist, duration] = stdout.trim().split('|||')
    console.log(`${title} / ${artist} / ${duration}s`)

    // STEP 3: upload the file to Appwrite Storage
    console.log('Uploading to Appwrite Storage...')
    const uploaded = await uploadFile(rowId, filePath, fileName)

    // STEP 4: build the public file URL
    const fileUrl = `${process.env.APPWRITE_ENDPOINT}/storage/buckets/${process.env.APPWRITE_BUCKET_ID}/files/${uploaded.$id}/view?project=${process.env.APPWRITE_PROJECT_ID}`

    // STEP 5: update the row. The row always exists now, so updateRow is enough,
    // and it leaves playCount and lastPlayedAt alone.
    await tablesDB.updateRow({
        databaseId: process.env.APPWRITE_DATABASE_ID,
        tableId: process.env.APPWRITE_TABLE_ID,
        rowId: rowId,
        data: {
            title: title,
            artist: artist,
            duration: parseInt(duration) || null,
            appwriteFileId: uploaded.$id,
            fileUrl: fileUrl,
            uploaded: true
        }
    })

    // STEP 6: delete the local temp file
    fs.unlinkSync(filePath)
    console.log('Done')
}

async function seedAll() {
    fs.mkdirSync('temp', { recursive: true })

    // Load the full list before seeding, so updates cannot shift the pages.
    const rows = await fetchAllRows()

    // Most played first, so stopping early still caches the best songs.
    const pending = rows
        .filter(row => row.$id.startsWith('yt_') && row.uploaded !== true)
        .sort((a, b) => b.playCount - a.playCount)

    console.log(`${rows.length} songs in database, ${pending.length} to seed`)

    const failed = []
    for (let i = 0; i < pending.length; i++) {
        const row = pending[i]
        console.log(`\n=== [${i + 1}/${pending.length}] ${row.title} (${row.$id}) ===`)
        try {
            await seedOne(row)
        } catch (err) {
            // continue to the next song instead of stopping the whole batch
            console.error('Failed:', err.message)
            failed.push(row.$id)
        }
        if (i < pending.length - 1) await sleep(DELAY_MS)
    }

    console.log(`\nAll done. Seeded ${pending.length - failed.length}, failed ${failed.length}`)
    if (failed.length > 0) console.log('Failed:', failed.join(', '))
}

seedAll().catch(err => {
    console.error('Could not run seeding:', err.message)
    process.exit(1)
})