'use client';

/** /wheel/setup/[campaignId]/uploads — every earlier upload and pick, newest first. */
import React from 'react';
import Link from 'next/link';
import { formatISTDateTime } from '@/lib/ist-date';
import { ErrorBox, Loading } from '../../../../scratch/_components/scratch-shared';
import { Empty, LINK, TableBox } from '../../../results/_components/results-ui';
import { count } from '../../../results/_lib/results-text';
import { CampaignScreen } from '../../_components/campaign-screen';
import { RejectedRows } from '../../_components/rejected-rows';
import { failureText, STACK, STACK_CELL } from '../../_components/setup-ui';
import { useFetch } from '../../_lib/hooks';
import { paths, setupApi, type UploadListItem } from '../../_lib/setup-api';

export default function SetupUploadsPage() {
  return <CampaignScreen tab="Previous uploads">{({ data }) => <Uploads campaignId={data.campaign.id} />}</CampaignScreen>;
}

/** The API sends the newest 100 and no total. */
const LIMIT = 100;
const STATUS: Record<UploadListItem['status'], string> = { PREVIEWED: 'Waiting: not saved yet', CONFIRMED: 'Saved', DISCARDED: 'Discarded: nothing saved' };

function Uploads({ campaignId }: { campaignId: string }) {
  const { load, retry } = useFetch(campaignId, () => setupApi.uploads(campaignId));
  if (load.status === 'loading') return <Loading label="Loading uploads…" />;
  if (load.status === 'error') return <ErrorBox message={`Couldn't load the uploads: ${failureText(load.failure)}`} onRetry={retry} />;
  const { items } = load.data;
  if (items.length === 0) {
    return (
      <Empty title="No uploads yet">
        <Link href={paths.add(campaignId)} className={`${LINK} inline-flex min-h-11 items-center`}>
          Add outlets
        </Link>
      </Empty>
    );
  }
  return (
    <div className="space-y-3">
      {items.length >= LIMIT && <p className="text-sm text-gray-600">Only the latest {LIMIT} uploads are shown.</p>}
      <TableBox label="Previous uploads">
        <table {...STACK.table}>
          <caption className="sr-only">Previous uploads. For a waiting upload the numbers say what would happen.</caption>
          <thead {...STACK.head}>
            <tr role="row" className="border-b border-gray-200 text-left text-xs font-medium text-gray-600">
              <th scope="col" className="px-3 py-2">Upload</th>
              <th scope="col" className="px-3 py-2">Status</th>
              <th scope="col" className="px-3 py-2 text-right">New</th>
              <th scope="col" className="px-3 py-2 text-right">Updated</th>
              <th scope="col" className="px-3 py-2 text-right">Needs a choice</th>
              <th scope="col" className="px-3 py-2 text-right">Rejected</th>
            </tr>
          </thead>
          <tbody {...STACK.body}>
            {items.map((u) => (
              <tr key={u.id} {...STACK.row}>
                <th scope="row" role="rowheader" className={`${STACK_CELL} font-normal`}>
                  <Link href={paths.upload(campaignId, u.id)} className={`${LINK} inline-block break-all py-1`}>
                    {u.source === 'PICKER' ? 'Picked from Loyaltybase' : (u.fileName ?? 'Excel file')}
                  </Link>
                  <span className="block text-xs text-gray-600">{formatISTDateTime(u.createdAt)}</span>
                </th>
                <td role="cell" data-label="Status" className={STACK_CELL}>
                  {STATUS[u.status] ?? u.status}
                  {u.confirmedAt && <span className="block text-xs text-gray-600">{formatISTDateTime(u.confirmedAt)}</span>}
                </td>
                <td role="cell" data-label="New" className={`${STACK_CELL} tabular-nums md:text-right`}>{count(u.createdCount)}</td>
                <td role="cell" data-label="Updated" className={`${STACK_CELL} tabular-nums md:text-right`}>{count(u.updatedCount)}</td>
                <td role="cell" data-label="Needs a choice" className={`${STACK_CELL} tabular-nums md:text-right`}>{count(u.heldCount)}</td>
                <td role="cell" data-label="Rejected" className={`${STACK_CELL} tabular-nums md:text-right`}>
                  {count(u.rejectedCount)}
                  {u.skippedCount > 0 && <span className="block text-xs text-gray-600">{count(u.skippedCount)} left out by choice</span>}
                  {/* The file holds the rows left out too. */}
                  {u.rejectedCount + u.skippedCount > 0 && (
                    <div className="mt-1 md:flex md:justify-end">
                      <RejectedRows campaignId={campaignId} uploadId={u.id} of={`${u.fileName ?? 'the pick'}, ${formatISTDateTime(u.createdAt)}`} />
                    </div>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </TableBox>
    </div>
  );
}
