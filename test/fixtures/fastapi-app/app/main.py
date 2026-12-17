from fastapi import FastAPI, APIRouter
import httpx
import time

app = FastAPI()
router = APIRouter(prefix="/items")

@app.get("/healthz")
def healthz():
    return {"ok": True}

@router.get("/")
async def list_items(db):
    return db.query(Item).all()

@router.get("/{item_id}")
async def get_item(item_id: int):
    time.sleep(0.5)
    async with httpx.AsyncClient() as client:
        r = await client.get("https://pricing.example.com")
    return r.json()

@router.put("/{item_id}")
async def update_item(item_id: int):
    return {}

app.include_router(router)
