// Copies every song from Appwrite Storage to Backblaze B2, then points its
// row at the new file. Deletes nothing. Safe to stop and run again.
//
//   node migrate-to-b2.js 3    copies 3 songs, to test
//   node migrate-to-b2.js      copies the rest
require('dotenv').config()

const { Client, TablesDB, Query } = require('node-appwrite')
const { uploadToB2, isOnB2 } = require('./b2')

const tablesDB = new TablesDB(new Client()
    .setEndpoint(process.env.APPWRITE_ENDPOINT)
    .setProject(process.env.APPWRITE_PROJECT_ID)
    .setKey(process.env.APPWRITE_API_KEY))

const table = {
    databaseId: process.env.APPWRITE_DATABASE_ID,
    tableId: process.env.APPWRITE_TABLE_ID
}

const PAGE_SIZE = 100
const COPIES_AT_ONCE = 4
const BACKEND_URL = 'https://echosphere-backend-b3ee.onrender.com'

async function fetchAllRows() {
    const allRows = []
    let cursor = null

    while (true) {
        const queries = [Query.limit(PAGE_SIZE)]
        if (cursor) queries.push(Query.cursorAfter(cursor))

        const { rows } = await tablesDB.listRows({ ...table, queries })
        allRows.push(...rows)
        if (rows.length < PAGE_SIZE) return allRows
        cursor = rows[rows.length - 1].$id
    }
}

// Asks the live backend for the song, exactly like the app does, and checks
// that the link plays and allows jumping to any point.
async function checkLikeTheApp(row) {
    const youtubeId = row.$id.slice('yt_'.length)
    const res = await fetch(`${BACKEND_URL}/stream/${youtubeId}`)
    const { streamUrl } = await res.json()
    if (!streamUrl || !streamUrl.startsWith('http')) {
        throw new Error('the backend is not ready. Is the new version live on Render, with the B2 keys?')
    }

    const audio = await fetch(streamUrl, { headers: { Range: 'bytes=0-99' } })
    await audio.arrayBuffer()
    if (audio.status !== 206) {
        throw new Error(`the backend's link answered ${audio.status} instead of 206. Check the B2 keys on Render.`)
    }
}

async function copyOne(row) {
    const res = await fetch(row.fileUrl)
    if (!res.ok) throw new Error(`Appwrite answered ${res.status}`)

    const buffer = Buffer.from(await res.arrayBuffer())
    if (buffer.length === 0) throw new Error('empty file')

    const type = res.headers.get('content-type') || 'application/octet-stream'
    const fileUrl = await uploadToB2(row.$id, buffer, type)

    // Last step, so a row only changes once its new file is safely stored.
    await tablesDB.updateRow({ ...table, rowId: row.$id, data: { fileUrl } })
    return buffer.length
}

// Copies one song and tests it. If it does not play, its old link goes back.
async function copyFirst(row) {
    const bytes = await copyOne(row)
    try {
        await checkLikeTheApp(row)
    } catch (err) {
        await tablesDB.updateRow({ ...table, rowId: row.$id, data: { fileUrl: row.fileUrl } })
        err.stopAll = true   // a setup problem, so every other song would fail too
        throw err
    }
    return bytes
}

async function main() {
    const limit = process.argv[2] ? Number(process.argv[2]) : Infinity
    if (!(limit > 0)) throw new Error('the number of songs must be 1 or more')

    const uploaded = (await fetchAllRows()).filter(row => row.uploaded === true && row.fileUrl)
    const pending = uploaded.filter(row => !isOnB2(row.fileUrl))
    const batch = pending.slice(0, limit)
    console.log(`${uploaded.length} saved songs, ${pending.length} not on B2 yet, copying ${batch.length}`)

    if (batch.length === 0) return

    let next = 0, done = 0, bytes = 0
    const failed = []

    function reportFailure(row, err) {
        failed.push(row.$id)
        console.error(`Failed: ${row.title} (${row.$id}): ${err.message}`)
    }

    // Make sure the whole chain works with one song before copying the rest.
    while (done === 0 && next < batch.length) {
        const row = batch[next++]
        try {
            bytes += await copyFirst(row)
            done++
            console.log(`[1/${batch.length}] ${row.title} (tested, it plays)`)
        } catch (err) {
            if (err.stopAll || failed.length >= 4) throw err
            reportFailure(row, err)
        }
    }

    // Each worker takes the next song until none are left.
    async function worker() {
        while (next < batch.length) {
            const row = batch[next++]
            try {
                bytes += await copyOne(row)
                done++
                console.log(`[${done}/${batch.length}] ${row.title}`)
            } catch (err) {
                reportFailure(row, err)
            }
        }
    }
    await Promise.all(Array.from({ length: COPIES_AT_ONCE }, worker))

    console.log(`\nCopied ${done} songs, ${(bytes / 1e9).toFixed(2)} GB. Failed ${failed.length}.`)
    if (failed.length > 0) console.log('Run it again to retry:', failed.join(', '))
}

main().catch(err => {
    console.error('Stopped:', err.message)
    process.exit(1)
})